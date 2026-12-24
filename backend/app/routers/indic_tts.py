"""Indic Tiny TTS router — local Kannada voice (ONNX, CPU).

Piper has no Kannada voice, so ``/api/v1/tts/indic`` serves Kannada from the
CC-BY-4.0 indic-tiny-tts model. The response shape matches the Piper endpoint
so the extension can consume it without a separate code path.
"""
import asyncio
import base64
import logging
import traceback

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from app.services import indic_tiny_tts_service

logger = logging.getLogger("aakashvani.tts_indic")

router = APIRouter(prefix="/api/v1", tags=["TTS - Indic Tiny"])


class TTSRequest(BaseModel):
    model_config = {"extra": "ignore"}
    text: str = Field(min_length=1, max_length=5000)
    target_lang: str = "kn-IN"
    voice: str = "female"


@router.post("/tts/indic")
async def synthesize_speech(req: TTSRequest):
    lang = req.target_lang
    if lang not in indic_tiny_tts_service.SUPPORTED_LANGUAGES:
        raise HTTPException(
            status_code=503,
            detail={
                "message": f"no Indic Tiny TTS voice available for '{lang}'.",
                "language_checkpoint_not_loaded": lang,
                "indic_voice_missing": lang,
                "supported": indic_tiny_tts_service.supported_languages(),
            },
        )
    if not indic_tiny_tts_service.is_available():
        raise HTTPException(
            status_code=503,
            detail={
                "message": "Indic Tiny TTS model assets are not installed.",
                "language_checkpoint_not_loaded": lang,
                "indic_model_missing": True,
            },
        )
    try:
        wav_bytes, duration = await asyncio.to_thread(
            indic_tiny_tts_service.synthesize, req.text, lang, req.voice
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        tb = traceback.format_exc()
        logger.error("Indic Tiny TTS synthesis failed [%s] text=%r\n%s", lang, req.text[:120], tb)
        raise HTTPException(
            status_code=503,
            detail={
                "message": f"Indic Tiny TTS synthesis failed for '{lang}': {exc}",
                "language_checkpoint_not_loaded": lang,
                "error": str(exc),
            },
        )
    return {
        "status": "success",
        "mode": "indic",
        "language_code": lang,
        "duration_seconds": round(duration, 3),
        "audio_base64": base64.b64encode(wav_bytes).decode("ascii"),
    }
