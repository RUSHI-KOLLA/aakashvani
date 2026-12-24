"""Piper ONNX TTS service (per-language, on demand).

Uses piper-tts (PiperVoice) + phonemizer (espeak-ng) + onnxruntime to turn
text into a PCM_16 WAV byte payload whose shape matches the TTS contract,
so the extension can consume Piper output with no changes.

Retain at most two sessions for the active language.

Exactly one language is resident at a time (VRAM-safe hot swap).
"""
import asyncio
import io
import logging
import os
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from app.services import piper_models, podcast_models

logger = logging.getLogger("aakashvani.piper_tts")

MAX_WORKERS = int(os.getenv("PIPER_TTS_MAX_WORKERS", "1"))
_TTS_EXECUTOR = ThreadPoolExecutor(max_workers=MAX_WORKERS, thread_name_prefix="piper-tts")

_state = {
    "loaded": False,
    "backend": "no model loaded",
    "lang": None,
    "voice": None,
    "sample_rate": 22050,
    "loading": False,
}
_load_lock = threading.Lock()
_voices: dict = {}  # (language, optional second voice) -> PiperVoice
_idle_timer = None


def _release_idle():
    with _load_lock:
        if threading.current_thread() is _idle_timer:
            _voices.clear()
            _state.update(loaded=False, voice=None, backend="no model loaded", lang=None, key=None)


def _touch_voice():
    global _idle_timer
    if _idle_timer:
        _idle_timer.cancel()
    seconds = max(0,int(os.getenv("PIPER_IDLE_SECONDS","120")))
    if seconds:
        _idle_timer = threading.Timer(seconds,_release_idle)
        _idle_timer.daemon = True
        _idle_timer.start()


# Hard cap on synthesis input length to avoid VITS memory blow-up on very long
# captions. Mirrors the spirit of the 450-char chunking but is looser
# because Piper is far lighter; the router still enforces max_length=5000.
MAX_SYNTH_CHARS = int(os.getenv("PIPER_TTS_MAX_CHARS", "1200"))


def _ensure_loaded_locked(lang: str, voice_id=None) -> None:
    """Load (or hot-swap to) the Piper voice for `lang`. Caller MUST hold _load_lock."""
    _touch_voice()
    key = (lang, voice_id)
    if _state["loaded"] and _state.get("key") == key and _state.get("voice") is not None:
        return
    voice = _voices.get(key)
    if voice is None:
        voice = _load_voice(lang, voice_id) if voice_id else _load_voice(lang)
        if _state["lang"] != lang:
            _voices.clear()
        _voices[key] = voice
    _state["key"] = key
    _state["voice"] = voice
    _state["sample_rate"] = int(voice.config.sample_rate)
    _state["lang"] = lang
    _state["loaded"] = True
    _state["backend"] = f"piper-onnx ({lang})"
    logger.info("Piper TTS [%s] loaded (sr=%d)", lang, _state["sample_rate"])


def _ensure_loaded(lang: str) -> None:
    """Public: load (or hot-swap to) the Piper voice for `lang`."""
    with _load_lock:
        _ensure_loaded_locked(lang)


def _load_voice(lang: str, voice_id=None):
    """Instantiate a PiperVoice for `lang`. Raises if the model is unavailable."""
    if not piper_models.is_available(lang):
        model_dir = piper_models.model_dir(lang)
        raise RuntimeError(
            f"Piper voice for {lang} missing at '{model_dir}' "
            "(need {stem}.onnx + {stem}.onnx.json). "
            "Trigger POST /api/v1/tts/piper/prepare to download it."
            .replace("{stem}", piper_models.voice_info(lang)["stem"] if piper_models.voice_info(lang) else "<voice>")
        )
    from piper import PiperVoice  # imported lazily so heavy deps load on first use
    import json
    import onnxruntime as ort
    from piper.config import PiperConfig

    options = ort.SessionOptions()
    options.intra_op_num_threads = max(1, int(os.getenv("PIPER_CPU_THREADS", "2")))
    options.inter_op_num_threads = 1
    options.add_session_config_entry("session.intra_op.allow_spinning", "0")
    model = piper_models.model_path(lang)
    config_file = piper_models.config_path(lang)
    if voice_id:
        if podcast_models.voices().get(lang) != voice_id:
            raise ValueError("Unknown or unavailable voice")
        model = podcast_models.ROOT / (voice_id + ".onnx")
        config_file = podcast_models.ROOT / (voice_id + ".onnx.json")
    session = ort.InferenceSession(str(model), options,
                                   providers=["CPUExecutionProvider"])
    config = json.loads(config_file.read_text(encoding="utf8"))
    if config["language"]["family"] != lang.split("-")[0]:
        raise ValueError("Voice language mismatch")
    voice = PiperVoice(session=session, config=PiperConfig.from_dict(config))
    return voice


async def startup() -> None:
    logger.info("Piper TTS ready (per-language on-demand loading)")


def shutdown() -> None:
    """Release ONNX sessions and shut down the thread pool executor."""
    with _load_lock:
        if _idle_timer:
            _idle_timer.cancel()
        _voices.clear()
        _state.update(loaded=False, voice=None, backend="no model loaded", lang=None)
    _TTS_EXECUTOR.shutdown(wait=False)
    logger.info("Piper TTS shut down")


def is_loaded() -> bool:
    return _state["loaded"]


def backend_name() -> str:
    return _state["backend"]


def current_language():
    return _state["lang"]


def is_loading():
    return _state["loading"]


def is_available(lang: str) -> bool:
    return piper_models.is_available(lang)


async def synthesize(text: str, target_lang: str, alternate: bool = False, target_seconds: float | None = None, voice_id: str | None = None) -> tuple[bytes, float]:
    """Synthesize `text` for `target_lang`, returning (wav_bytes, duration_seconds).

    Load and synthesis run atomically inside a single executor call so concurrent
    requests for different languages cannot hot-swap the resident voice between
    loading and synthesizing.
    """
    if target_lang not in piper_models.PIPER_VOICES:
        raise ValueError(f"Unsupported target language '{target_lang}' for Piper TTS.")
    if not piper_models.is_available(target_lang):
        raise RuntimeError(f"__PIPER_MODEL_MISSING__{target_lang}")
    loop = asyncio.get_running_loop()
    return await loop.run_in_executor(_TTS_EXECUTOR, _synthesize_once, text, target_lang, alternate, target_seconds, voice_id)


def _sanitize_text(text: str) -> str:
    """Strip problematic inputs before sending to Piper (espeak-ng + VITS)."""
    import re
    t = (text or "").strip()
    if not t:
        return ""
    t = re.sub(r"\s+", " ", t).strip()
    # Remove trailing isolated punctuation run that yields empty/no phonemes
    t = re.sub(r"[\s\-–—,.!?;:'\"()\[\]{}]+$", "", t).strip()
    # Drop characters outside basic latin + Indic scripts; anything else -> space
    t = re.sub(r"[^\w\s\u0900-\u0D7F\u0A00-\u0A7F\u0B00-\u0B7F.,!?;:()'\"-]", " ", t)
    # Split camelCase brands/acronyms so espeak pronounces them as separate
    # words/letters instead of one mangled token: GenZ -> "Gen Z",
    # ChatGPT -> "Chat GPT" (read as letters), iPhone -> "i Phone",
    # APIKey -> "API Key". Indic script has no case, so this is Latin-only.
    t = re.sub(r"(?<=[a-z])(?=[A-Z])", " ", t)
    t = re.sub(r"(?<=[A-Z])(?=[A-Z][a-z])", " ", t)
    t = re.sub(r"(?<=[A-Za-z])(?=\d)", " ", t)
    t = re.sub(r"(?<=\d)(?=[A-Za-z])", " ", t)
    t = re.sub(r"\s+", " ", t).strip()
    if not t:
        return ""
    if len(t) > MAX_SYNTH_CHARS:
        raise ValueError("Speech too long for one utterance")
    return t


def _synthesize_once(text, target_lang, alternate=False, target_seconds=None, voice_id=None):
    """Load (if needed) then synthesize, atomically, within one executor call."""
    import traceback
    import numpy as np
    import soundfile as sf

    t0 = time.time()
    try:
        cleaned = _sanitize_text(text)
        if not cleaned:
            raise ValueError("empty text after sanitization (input was punctuation/whitespace only)")

        with _load_lock:
            _ensure_loaded_locked(target_lang, voice_id)
            voice = _state["voice"]
            sr = int(_state["sample_rate"])

        if voice is None:
            raise RuntimeError("Piper TTS not loaded — checkpoint missing or load failed.")

        # Piper handles phonemization (espeak-ng) + VITS inference internally.
        # Fit the synthesis pace to the source slot: measured natural rate is
        # ~19 phonemes/s at length_scale 1.0 (te-IN calibration), and the
        # effective speedup scales sub-linearly with the pace parameter
        # (eff ≈ pace^0.8), so invert that when choosing the parameter.
        # Cap the parameter at 1.45 (~1.3x effective) to stay intelligible;
        # the extension's pitch-preserving playback rate absorbs the rest.
        # Preserve every word even if the translation cannot fit the window.
        if target_seconds and target_seconds > 0.4:
            from piper.config import SynthesisConfig
            units = sum(len(phrase) for phrase in voice.phonemize(cleaned))
            needed = units / (19.0 * target_seconds)  # effective speedup required
            if needed > 1.0:
                pace = min(1.45, needed ** 1.25)
                config = SynthesisConfig(length_scale=voice.config.length_scale / pace)
                chunks = list(voice.synthesize(cleaned, syn_config=config))
            else:
                chunks = list(voice.synthesize(cleaned))
        else:
            chunks = list(voice.synthesize(cleaned))
        if not chunks:
            raise ValueError("Piper produced no audio frames")

        pcm = b"".join(getattr(c, "audio_int16_bytes", b"") for c in chunks)
        audio = np.frombuffer(pcm, dtype="<i2")
        if audio.size == 0:
            raise ValueError("Piper produced empty audio")

        # A second pitch register without loading a second voice model.
        # Playback fits the resulting duration with pitch preservation.
        if alternate:
            audio = np.interp(np.arange(0, audio.size, 1.11),
                              np.arange(audio.size), audio).astype("<i2")

        # Trim the long leading/trailing silences Piper emits per utterance
        # (measured 0.13-0.62s leading). Keeping them makes every fragment
        # slower than the speech it replaces, which is a major source of
        # unbounded dub lateness on continuous playback. Keep a small
        # natural pad at both edges.
        if audio.size > sr // 2:
            peak = int(np.max(np.abs(audio))) if audio.size else 0
            threshold = max(256, int(peak * 0.02))
            above = np.flatnonzero(np.abs(audio) > threshold)
            if above.size:
                pad = int(sr * 0.06)
                start = max(0, int(above[0]) - pad)
                end = min(audio.size, int(above[-1]) + pad)
                if end - start >= sr // 10:
                    audio = audio[start:end]
        buf = io.BytesIO()
        sf.write(buf, audio, sr, subtype="PCM_16", format="WAV")
        duration = float(len(audio)) / sr
        logger.info("Piper TTS [%s]: %.2fs audio in %.2fs", target_lang, duration, time.time() - t0)
        return buf.getvalue(), duration

    except Exception as e:
        tb = traceback.format_exc()
        logger.error("Piper TTS synthesis failed [%s]: %s\n%s", target_lang, e, tb)
        raise


# ================================================================
# STREAMING SYNTHESIS (yields audio chunks as generated)
# ================================================================

async def synthesize_stream(text: str, target_lang: str):
    """Stream synthesis: yields (pcm16_bytes, duration_seconds, is_final) for each chunk.
    
    Yields one chunk per sentence. Each chunk is raw PCM16 bytes at the voice's sample rate.
    """
    if target_lang not in piper_models.PIPER_VOICES:
        raise ValueError(f"Unsupported target language '{target_lang}' for Piper TTS.")
    if not piper_models.is_available(target_lang):
        raise RuntimeError(f"__PIPER_MODEL_MISSING__{target_lang}")

    loop = asyncio.get_running_loop()
    async for chunk in _synthesize_stream_generator(text, target_lang):
        yield chunk


async def _synthesize_stream_generator(text: str, target_lang: str):
    """Generator that yields (pcm16_bytes, duration_seconds, is_final) for each sentence."""
    import numpy as np
    import soundfile as sf
    import io

    try:
        with _load_lock:
            _ensure_loaded_locked(target_lang)
            voice = _state["voice"]
            sr = int(_state["sample_rate"])

        if voice is None:
            raise RuntimeError("Piper TTS not loaded — checkpoint missing or load failed.")

        # Piper's synthesize() is already a generator yielding one AudioChunk per sentence
        for chunk in voice.synthesize(text):
            audio_float = chunk.audio_float_array  # float32 [-1, 1]
            if audio_float.size == 0:
                continue

            # Convert float32 [-1,1] to int16 PCM
            audio_int16 = (audio_float * 32767).astype(np.int16)
            pcm16 = audio_int16.tobytes()
            duration = float(len(audio_float)) / sr

            yield pcm16, duration, False  # Not final (more chunks may follow)

        # Signal completion
        yield b"", 0.0, True

    except Exception as e:
        import traceback
        tb = traceback.format_exc()
        logger.error("Piper TTS stream synthesis failed [%s]: %s\n%s", target_lang, e, tb)
        raise
