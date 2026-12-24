"""Piper ONNX TTS router.

Endpoints:
  POST /api/v1/tts/piper                synthesize (auto-loads voice if model present)
  POST /api/v1/tts/piper/stream         stream synthesis (chunks per sentence)
  POST /api/v1/tts/piper/prepare        start background voice download (~60MB)
  GET  /api/v1/tts/piper/prepare/status poll download progress

Response shape matches the TTS contract so the extension can
consume Piper output with no changes (status, mode="piper", language_code,
duration_seconds, audio_base64). Missing/unsupported language -> 503 with
checkpoint_missing, matching the TTS error contract.
"""
import base64
import logging
import traceback

from fastapi import APIRouter, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from app.services import piper_models, piper_tts

logger = logging.getLogger("aakashvani.tts_piper")

router = APIRouter(prefix="/api/v1", tags=["TTS - Piper"])


class TTSRequest(BaseModel):
    model_config = {"extra": "ignore"}
    text: str = Field(min_length=1, max_length=5000)
    target_lang: str = "te-IN"
    voice_id: str | None = Field(None, max_length=40)
    alternate: bool = False
    target_seconds: float | None = Field(None, gt=0, le=120)


class PrepareRequest(BaseModel):
    lang: str = "te-IN"


@router.post("/tts/piper")
async def synthesize_speech(req: TTSRequest):
    lang = req.target_lang
    if lang not in piper_models.PIPER_VOICES:
        raise HTTPException(
            status_code=503,
            detail={
                "message": f"no Piper voice available for '{lang}'.",
                "language_checkpoint_not_loaded": lang,
                "piper_voice_missing": lang,
                "supported": list(piper_models.PIPER_VOICES.keys()),
            },
        )
    if not piper_models.is_available(lang):
        raise HTTPException(
            status_code=503,
            detail={
                "message": f"Piper voice for '{lang}' not downloaded yet. Trigger download first.",
                "language_checkpoint_not_loaded": lang,
                "checkpoint_missing": lang,
                "prepare_hint": f"POST /api/v1/tts/piper/prepare {{\"lang\":\"{lang}\"}}",
            },
        )
    try:
        if req.voice_id:
            from app.services import podcast_models
            if podcast_models.voices().get(lang) != req.voice_id:
                raise HTTPException(status_code=422, detail="Unsupported or missing voice")
            wav_bytes, duration = await piper_tts.synthesize(req.text, lang, False, req.target_seconds, req.voice_id)
        elif req.alternate or req.target_seconds:
            wav_bytes, duration = await piper_tts.synthesize(req.text, lang, req.alternate, req.target_seconds)
        else:
            wav_bytes, duration = await piper_tts.synthesize(req.text, lang)
    except HTTPException:
        raise
    except RuntimeError as exc:
        msg = str(exc)
        if msg.startswith("__PIPER_MODEL_MISSING__"):
            missing = msg.replace("__PIPER_MODEL_MISSING__", "")
            raise HTTPException(
                status_code=503,
                detail={
                    "message": f"Piper voice for {missing} is not downloaded yet.",
                    "language_checkpoint_not_loaded": missing,
                    "checkpoint_missing": missing,
                    "prepare_hint": f"POST /api/v1/tts/piper/prepare {{\"lang\":\"{missing}\"}}",
                },
            )
        if "not loaded" in msg.lower() or "voice" in msg.lower():
            raise HTTPException(
                status_code=503,
                detail={"message": f"Piper voice not loaded: {msg}", "language_checkpoint_not_loaded": lang},
            )
        tb = traceback.format_exc()
        logger.error("Piper RuntimeError 503 [%s]: %s\n%s", lang, msg, tb)
        raise HTTPException(status_code=503, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        tb = traceback.format_exc()
        logger.error("Piper synthesis failed [%s]\n%s", lang, tb)
        raise HTTPException(
            status_code=503,
            detail={
                "message": f"Piper voice not loaded or synthesis failed for '{lang}': {exc}",
                "language_checkpoint_not_loaded": lang,
                "error": str(exc),
            },
        )
    return {
        "status": "success",
        "mode": "piper",
        "language_code": lang,
        "voice_id": req.voice_id or "default",
        "duration_seconds": round(duration, 3),
        "audio_base64": base64.b64encode(wav_bytes).decode("ascii"),
    }


# ================================================================
# STREAMING ENDPOINT
# ================================================================

class StreamRequest(BaseModel):
    model_config = {"extra": "ignore"}
    text: str = Field(min_length=1, max_length=5000)
    target_lang: str = "te-IN"


@router.post("/tts/piper/stream")
async def synthesize_stream(req: StreamRequest):
    """Stream audio chunks as they're generated (one chunk per sentence).
    
    Returns raw PCM16 chunks with a simple framing:
    - Each chunk: 4-byte little-endian length + PCM16 bytes
    - Final chunk: length = 0
    """
    lang = req.target_lang
    if lang not in piper_models.PIPER_VOICES:
        raise HTTPException(
            status_code=503,
            detail={
                "message": f"no Piper voice available for '{lang}'.",
                "language_checkpoint_not_loaded": lang,
                "piper_voice_missing": lang,
                "supported": list(piper_models.PIPER_VOICES.keys()),
            },
        )
    if not piper_models.is_available(lang):
        raise HTTPException(
            status_code=503,
            detail={
                "message": f"Piper voice for '{lang}' not downloaded yet. Trigger download first.",
                "language_checkpoint_not_loaded": lang,
                "checkpoint_missing": lang,
                "prepare_hint": f"POST /api/v1/tts/piper/prepare {{\"lang\":\"{lang}\"}}",
            },
        )

    async def stream_generator():
        try:
            async for pcm16, duration, is_final in piper_tts.synthesize_stream(req.text, lang):
                if is_final:
                    # Final marker: 4-byte length = 0
                    yield b"\x00\x00\x00\x00"
                    break
                # Frame: 4-byte little-endian length + PCM16 data
                length = len(pcm16)
                yield length.to_bytes(4, "little") + pcm16
        except Exception as e:
            # Log error but don't break the stream - client will handle timeout
            logger.error("Piper stream synthesis failed: %s\n%s", e, traceback.format_exc())
            raise

    return StreamingResponse(
        stream_generator(),
        media_type="application/octet-stream",
        headers={
            "X-Audio-Sample-Rate": str(piper_tts._state.get("sample_rate", 22050)),
            "X-Audio-Channels": "1",
            "X-Audio-Format": "pcm16",
        }
    )


@router.post("/tts/piper/prepare")
async def prepare_voice(req: PrepareRequest):
    """Start downloading the Piper voice for `lang` in the background."""
    result = piper_models.prepare(req.lang)
    if not result.get("ok"):
        raise HTTPException(status_code=400, detail=result.get("error", "prepare failed"))
    return result


@router.get("/tts/piper/prepare/status")
async def prepare_status(lang: str | None = None):
    if lang and lang in piper_models.PIPER_VOICES:
        st = piper_models.status(lang)
    else:
        st = piper_models.status()
    st["voices_available"] = piper_models.available_languages()
    st["tts_loaded"] = piper_tts.is_loaded()
    st["tts_current_lang"] = piper_tts.current_language()
    try:
        st["all_status"] = piper_models.status_all()
    except Exception:
        pass
    return st
