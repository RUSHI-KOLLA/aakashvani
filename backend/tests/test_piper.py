import sys
import time

sys.path.insert(0, "backend")

from app.services import piper_models, piper_tts  # noqa: E402

PASS = 0
FAIL = 0


def assert_(cond, msg):
    global PASS, FAIL
    if cond:
        PASS += 1
        print(f"  PASS: {msg}")
    else:
        FAIL += 1
        print(f"  FAIL: {msg}")


def wait_available(lang, timeout=120):
    """Poll until a Piper voice is ready (downloads in background via prepare)."""
    if piper_models.is_available(lang):
        return True
    result = piper_models.prepare(lang)
    assert result.get("ok"), f"prepare({lang}) failed: {result}"
    deadline = time.time() + timeout
    while time.time() < deadline:
        if piper_models.is_available(lang):
            return True
        st = piper_models.status(lang)
        if st.get("status") == "error":
            return False
        time.sleep(2)
    return piper_models.is_available(lang)


def test_piper_voice_info():
    # te/hi/ml/mr have configured Piper voices
    for lang, expected_stem in [
        ("te-IN", "te_IN-maya-medium"),
        ("hi-IN", "hi_IN-pratham-medium"),
        ("ml-IN", "ml_IN-arjun-medium"),
        ("mr-IN", "mr_IN-google-medium"),
    ]:
        info = piper_models.voice_info(lang)
        assert_(info is not None, f"{lang} voice info present")
        assert_(info["stem"] == expected_stem, f"{lang} stem correct ({info['stem'] if info else None})")
    # ta-IN (Tamil) and kn-IN (Kannada) have NO Piper voice -> explicitly unsupported
    assert_(piper_models.voice_info("ta-IN") is None, "ta-IN has no Piper voice (unsupported)")
    assert_(piper_models.voice_info("kn-IN") is None, "kn-IN has no Piper voice (unsupported; was mis-mapped to Georgian ka_GE)")
    assert_("kn-IN" not in piper_models.PIPER_VOICES, "kn-IN removed from PIPER_VOICES (no Kannada voice exists)")
    assert_("ta-IN" not in piper_models.PIPER_VOICES, "ta-IN not in PIPER_VOICES")
    print(f"  configured voices: {sorted(piper_models.PIPER_VOICES.keys())}")


def test_piper_language_voice_mapping_correctness():
    """Regression: every configured voice's config.json language.family must match the app lang code.

    This is the test that catches the kn-IN -> ka_GE (Georgian) mis-mapping:
    family "ka" != app code "kn". Without it, an unrelated voice would be used silently.
    """
    mismatches = []
    for lang in sorted(piper_models.PIPER_VOICES):
        cfg = piper_models.voice_config(lang)
        assert_(cfg is not None, f"{lang}: voice config fetchable")
        if cfg is None:
            continue
        family = (cfg.get("language") or {}).get("family")
        expected = lang.split("-")[0]
        name = (cfg.get("language") or {}).get("name_english")
        if family != expected:
            mismatches.append(f"{lang} -> family={family} ({name}), expected {expected}")
    assert_(not mismatches, "language-to-voice mapping correct for all configured voices"
            + ("; mismatches: " + "; ".join(mismatches) if mismatches else ""))
    for lang in sorted(piper_models.PIPER_VOICES):
        cfg = piper_models.voice_config(lang)
        family = (cfg.get("language") or {}).get("family")
        name = (cfg.get("language") or {}).get("name_english")
        print(f"  {lang} -> {family} ({name})")


def test_piper_prepare_downloads_real_model():
    ok = wait_available("te-IN")
    assert_(ok, "te-IN Piper voice downloaded and available (real HF model)")
    assert_(piper_models.is_available("te-IN"), "is_available(te-IN) true after prepare")
    # prepare() guarantees the per-lang status is "ready" (sets already_available/ready)
    result = piper_models.prepare("te-IN")
    assert_(result.get("ok") and result.get("status") == "ready", f"prepare ready: {result}")
    st = piper_models.status("te-IN")
    assert_(st.get("status") == "ready", f"te-IN status ready, got {st.get('status')}")
    m = piper_models.model_path("te-IN")
    c = piper_models.config_path("te-IN")
    assert_(m.exists() and m.stat().st_size > 1_000_000, f"onnx model present and large: {m}")
    assert_(c.exists() and c.stat().st_size > 0, f"config present: {c}")
    assert_("te-IN" in piper_models.available_languages(), "te-IN in available_languages()")


def test_piper_synthesize_real_telugu():
    assert wait_available("te-IN"), "te-IN model must be available"
    import asyncio
    import soundfile as sf
    import io
    wav, dur = asyncio.run(piper_tts.synthesize("నమస్తే telugu hello world", "te-IN"))
    assert_(isinstance(wav, bytes) and len(wav) > 1000, f"nonempty WAV bytes ({len(wav)})")
    assert_(dur > 0, f"positive duration ({dur})")
    data, sr = sf.read(io.BytesIO(wav))
    assert_(sr == 22050, f"sample rate 22050, got {sr}")
    assert_(len(data) > 0, "nonzero audio samples")
    assert_(int((data != 0).sum()) > 0, "audio contains signal")
    assert_(piper_tts.is_loaded(), "tts marked loaded after synthesize")
    assert_(piper_tts.current_language() == "te-IN", "current language te-IN")
    # Edge silences are trimmed: a short utterance must start speaking almost
    # immediately instead of after Piper's 0.3s+ leading pad.
    import numpy as np
    sig = np.abs(data)
    peak = float(sig.max()) if sig.size else 0.0
    above = np.flatnonzero(sig > max(0.01, peak * 0.02))
    lead = (above[0] / sr) if above.size else 999.0
    assert_(lead < 0.25, f"leading silence trimmed ({lead:.2f}s)")
    print(f"  Telugu synth: {len(wav)} bytes, {dur:.2f}s, sr={sr}, nonzero={int((data != 0).sum())}")


def test_piper_synthesize_real_hindi():
    assert wait_available("hi-IN"), "hi-IN model must be available"
    import asyncio
    import soundfile as sf
    import io
    wav, dur = asyncio.run(piper_tts.synthesize("नमस्ते हिंदी", "hi-IN"))
    assert_(isinstance(wav, bytes) and len(wav) > 1000, f"nonempty Hindi WAV ({len(wav)})")
    assert_(dur > 0, "positive Hindi duration")
    data, sr = sf.read(io.BytesIO(wav))
    assert_(sr == 22050, f"Hindi sr 22050, got {sr}")
    print(f"  Hindi synth: {len(wav)} bytes, {dur:.2f}s")


def test_piper_missing_model_scenario():
    # ml-IN (Malayalam) has a Piper voice configured but model NOT downloaded -> __PIPER_MODEL_MISSING__
    assert_("ml-IN" in piper_models.PIPER_VOICES, "ml-IN voice is configured")
    # Guarantee the missing state (hermetic: prior E2E runs may have downloaded it)
    _remove_voice_files("ml-IN")
    assert_(not piper_models.is_available("ml-IN"), "ml-IN model not downloaded yet")
    import asyncio
    try:
        asyncio.run(piper_tts.synthesize("നമസ്കാരം മലയാളം", "ml-IN"))
        assert_(False, "expected RuntimeError for ml-IN missing model")
    except RuntimeError as exc:
        assert_("__PIPER_MODEL_MISSING__ml-IN" in str(exc), f"missing-model error raised: {exc}")
    # ta-IN and kn-IN have NO Piper voice configured at all -> unsupported (ValueError), permanent
    for lang in ("ta-IN", "kn-IN"):
        assert_(not piper_models.is_available(lang), f"{lang} unavailable (no Piper voice)")
        assert_(lang not in piper_models.PIPER_VOICES, f"{lang} not in PIPER_VOICES")
        try:
            asyncio.run(piper_tts.synthesize("hi", lang))
            assert_(False, f"expected ValueError for unsupported {lang}")
        except ValueError as exc:
            assert_("Unsupported target language" in str(exc), f"{lang} unsupported error: {exc}")


def _remove_voice_files(lang: str):
    """Delete downloaded voice files for `lang` (test-only, hermetic missing state)."""
    import shutil
    d = piper_models.model_dir(lang)
    if d.exists():
        shutil.rmtree(d)


def test_piper_unsupported_lang():
    import asyncio
    # fully unknown language code
    try:
        asyncio.run(piper_tts.synthesize("hi", "xx-YY"))
        assert_(False, "expected ValueError for unsupported lang")
    except ValueError as exc:
        assert_("Unsupported target language" in str(exc), f"unsupported lang error: {exc}")
    # app-supported language with no Piper voice (kn-IN / ta-IN)
    for lang in ("kn-IN", "ta-IN"):
        try:
            asyncio.run(piper_tts.synthesize("hi", lang))
            assert_(False, f"expected ValueError for unsupported {lang}")
        except ValueError as exc:
            assert_("Unsupported target language" in str(exc), f"{lang} unsupported: {exc}")


def test_piper_sanitize_brand_splitting():
    # CamelCase brands/acronyms are split so espeak pronounces them as
    # separate words/letters (GenZ -> "Gen Z", ChatGPT -> "Chat GPT").
    cases = {
        "GenZ and ChatGPT": "Gen Z and Chat GPT",
        "iPhone15": "i Phone 15",
        "APIKey": "API Key",
        "YouTube and TikTok": "You Tube and Tik Tok",
        "నమస్తే": "నమస్తే",
    }
    for src, expected in cases.items():
        got = piper_tts._sanitize_text(src)
        assert_(got == expected, f"sanitize {src!r} -> {got!r}, expected {expected!r}")


def test_piper_empty_text():
    assert wait_available("te-IN")
    import asyncio
    try:
        asyncio.run(piper_tts.synthesize("   !!!   ", "te-IN"))
        assert_(False, "expected ValueError for empty text")
    except ValueError as exc:
        assert_("empty text" in str(exc).lower(), f"empty text error: {exc}")


def test_piper_broken_stdout():
    """A dead stdout must not turn a synthesis failure into an HTTP 500.

    The error handlers used print(), which raises BrokenPipeError when the
    server's stdout is a pipe whose reader has gone away.  That escaped the
    handler as an unhandled exception.
    """
    import asyncio

    class BrokenStdout:
        def write(self, _data):
            raise BrokenPipeError("stdout pipe is closed")

        def flush(self):
            raise BrokenPipeError("stdout pipe is closed")

    assert wait_available("te-IN")

    # The service layer must report the real failure, not a BrokenPipeError.
    old_stdout = sys.stdout
    sys.stdout = BrokenStdout()
    try:
        asyncio.run(piper_tts.synthesize("   !!!   ", "te-IN"))
        err = None
    except ValueError as exc:
        err = exc
    except Exception as exc:  # pragma: no cover - the regression
        err = exc
    finally:
        sys.stdout = old_stdout
    assert_(
        isinstance(err, ValueError),
        f"a broken stdout does not mask the real error (got {type(err).__name__}: {err})",
    )

    # And the HTTP layer must return a normal error response, not a 500.
    from fastapi.testclient import TestClient

    from app.main import app

    old_stdout = sys.stdout
    sys.stdout = BrokenStdout()
    try:
        with TestClient(app) as client:
            resp = client.post(
                "/api/v1/tts/piper",
                json={"text": "   !!!   ", "target_lang": "te-IN"},
            )
        status = resp.status_code
    except Exception as exc:  # pragma: no cover - the regression
        status = f"exception: {exc}"
    finally:
        sys.stdout = old_stdout
    assert_(status != 500, f"/api/v1/tts/piper does not return 500 with a broken stdout (got {status})")


if __name__ == "__main__":
    test_piper_voice_info()
    test_piper_language_voice_mapping_correctness()
    test_piper_prepare_downloads_real_model()
    test_piper_synthesize_real_telugu()
    test_piper_synthesize_real_hindi()
    test_piper_missing_model_scenario()
    test_piper_unsupported_lang()
    test_piper_empty_text()
    test_piper_broken_stdout()
    print(f"\nPIPER TESTS: {PASS} pass, {FAIL} fail")
    sys.exit(1 if FAIL else 0)
