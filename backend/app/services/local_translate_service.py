"""Local English→Indic translation via IndicTrans2 (CTranslate2 int8).

Chrome's built-in Translator is the first choice for edge/auto mode, but its
per-language model is downloaded on demand and can be unavailable or slow on
first use. This service provides a deterministic local fallback that supports
Kannada (and the other Indic languages) without any cloud key.

Runtime: `bhashantar` (MIT) + CTranslate2 int8, no torch/fairseq.
Model: zaidwhys/indictrans2-en-indic-dist-200M-ct2-int8 (MIT).
"""
from __future__ import annotations

import logging
import os
import threading

logger = logging.getLogger("aakashvani.local_translate")

# BCP-47 (app) -> IndicTrans2 language tag.
LANG_TAGS = {
    "te-IN": "tel_Telu",
    "hi-IN": "hin_Deva",
    "kn-IN": "kan_Knda",
    "ta-IN": "tam_Taml",
    "ml-IN": "mal_Mlym",
    "mr-IN": "mar_Deva",
    "bn-IN": "ben_Beng",
    "gu-IN": "guj_Gujr",
    "pa-IN": "pan_Guru",
    "od-IN": "ory_Orya",
    "en-IN": "eng_Latn",
}

_lock = threading.RLock()
_translate = None
_load_error: str | None = None


def is_available() -> bool:
    try:
        import bhashantar  # noqa: F401
        return True
    except Exception:
        return False


def supported_languages() -> list[str]:
    return sorted(LANG_TAGS.keys())


def _load():
    global _translate, _load_error
    with _lock:
        if _translate is not None:
            return _translate
        try:
            from bhashantar.engine import Translator

            _translate = Translator(threads=max(1, int(os.getenv("TRANSLATION_THREADS", "2")))).translate
            _load_error = None
            return _translate
        except Exception as exc:  # pragma: no cover - optional dependency
            _load_error = str(exc)
            logger.exception("failed to load bhashantar")
            raise


def translate(text: str, target_lang: str = "kn-IN") -> str:
    """Translate English `text` to `target_lang`. Returns the translated string."""
    if not text or not text.strip():
        return ""
    # The model is English→Indic only; English target is a no-op.
    if target_lang == "en-IN":
        return text
    tag = LANG_TAGS.get(target_lang)
    if not tag:
        raise ValueError(f"local translation does not support {target_lang}")
    fn = _load()
    with _lock:
        out = fn([text], tgt=tag)
    if not out:
        return ""
    return out[0]


def status() -> dict:
    return {
        "available": is_available(),
        "languages": supported_languages(),
        "error": _load_error,
    }
