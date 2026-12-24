"""Indic Tiny TTS (ONNX) service — local Kannada voice.

The rhasspy/piper-voices catalogue has no Kannada voice, so Kannada is served
by the CC-BY-4.0 `sulabhkatiyar/indic-tiny-tts-kannada` model instead. It is a
22.5M-parameter Matcha/Vocos model exported to ONNX and runs on CPU with
onnxruntime only (no PyTorch, no eSpeak).

Model assets live in ``backend/checkpoints/indic_tiny_tts_kn`` (config.json,
onnx/*.onnx and the ``indic_tiny_tts`` Python package). The package is added to
``sys.path`` lazily so the rest of the backend does not depend on it.
"""
from __future__ import annotations

import io
import logging
import sys
import threading
from pathlib import Path

logger = logging.getLogger("aakashvani.indic_tiny_tts")

MODEL_DIR = Path(
    __import__("os").getenv(
        "INDIC_TINY_TTS_KN_DIR",
        Path(__file__).resolve().parents[2] / "checkpoints" / "indic_tiny_tts_kn",
    )
)

SUPPORTED_LANGUAGES = ("kn-IN",)
DEFAULT_VOICE = "female"

_lock = threading.RLock()
_tts = None
_load_error: str | None = None


def is_available() -> bool:
    """True when the model assets are present on disk."""
    return (MODEL_DIR / "config.json").is_file() and (MODEL_DIR / "onnx").is_dir()


def backend_name() -> str:
    return "indic-tiny-tts"


def supported_languages() -> list[str]:
    return list(SUPPORTED_LANGUAGES)


def _load():
    global _tts, _load_error
    with _lock:
        if _tts is not None:
            return _tts
        if not is_available():
            raise RuntimeError(f"Indic Tiny TTS model not found at {MODEL_DIR}")
        # The downloaded repo ships its own `indic_tiny_tts` package.
        model_path = str(MODEL_DIR)
        if model_path not in sys.path:
            sys.path.insert(0, model_path)
        try:
            from indic_tiny_tts import TinyTTSOnnx  # type: ignore

            _tts = TinyTTSOnnx.from_pretrained(model_path, threads=2)
            _load_error = None
            logger.info("Indic Tiny TTS loaded from %s", MODEL_DIR)
            return _tts
        except Exception as exc:  # pragma: no cover - depends on optional assets
            _load_error = str(exc)
            logger.exception("failed to load Indic Tiny TTS")
            raise


def synthesize(text: str, language: str = "kn-IN", voice: str = DEFAULT_VOICE) -> tuple[bytes, float]:
    """Synthesize ``text`` to 16-bit PCM WAV bytes. Returns (wav_bytes, duration_s)."""
    if language not in SUPPORTED_LANGUAGES:
        raise ValueError(f"Indic Tiny TTS does not support {language}")
    if not text or not text.strip():
        raise ValueError("empty text")

    tts = _load()
    import numpy as np
    import soundfile as sf

    with _lock:
        wav = tts.synthesize(text, voice=voice)
    if wav is None or len(wav) == 0:
        raise RuntimeError("Indic Tiny TTS produced no audio")
    wav = np.clip(wav, -1.0, 1.0)
    buf = io.BytesIO()
    sf.write(buf, wav, tts.sample_rate, format="WAV", subtype="PCM_16")
    duration = float(len(wav)) / float(tts.sample_rate)
    return buf.getvalue(), duration


def status() -> dict:
    return {
        "available": is_available(),
        "loaded": _tts is not None,
        "languages": supported_languages(),
        "model_dir": str(MODEL_DIR),
        "error": _load_error,
    }
