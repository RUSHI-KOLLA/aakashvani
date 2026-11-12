"""Telemetry router — buffer health ingest and playout advice."""

from collections import deque
from fastapi import APIRouter
from pydantic import BaseModel, Field

router = APIRouter(prefix="/api/v1/telemetry", tags=["Telemetry"])

# Rolling window for buffer health history (max 256 samples)
_BUFFER_HISTORY: deque[dict] = deque(maxlen=256)


class BufferHealth(BaseModel):
    depth: int = Field(ge=0, description="Current jitter buffer depth (chunks)")
    underruns: int = Field(ge=0, description="Number of buffer underruns since last report")
    translation_ms_p50: float = Field(ge=0, description="P50 translation latency in milliseconds")
    tts_ms_p50: float = Field(ge=0, description="P50 TTS latency in milliseconds")
    late_ms: float = Field(ge=0, description="Segment lateness in milliseconds")


class PlayoutAdvice(BaseModel):
    scaling_factor: float = Field(ge=0.95, le=1.0, description="Playback rate scaling factor")
    cushion_chunks: int = Field(ge=1, le=6, description="Adaptive cushion threshold (chunks)")


@router.post("/buffer", response_model=PlayoutAdvice)
async def ingest_buffer_health(health: BufferHealth) -> PlayoutAdvice:
    """
    Ingest buffer health metrics and return playout advice.
    
    Scaling logic:
    - pressure = underruns + max(0, 3 - depth)
    - scaling = 1.0 - min(0.05, 0.01 * pressure) [floor 0.95]
    - cushion = max(1, min(6, round(p50_latency / 400ms)))
      where p50_latency = max(translation_ms_p50, tts_ms_p50)
    """
    # Store in rolling window
    _BUFFER_HISTORY.append(health.model_dump())
    
    # Calculate pressure
    pressure = health.underruns + max(0, 3 - health.depth)
    
    # Calculate scaling factor
    scaling_reduction = min(0.05, 0.01 * pressure)
    scaling_factor = max(0.95, 1.0 - scaling_reduction)
    
    # Calculate cushion based on max P50 latency
    p50_latency = max(health.translation_ms_p50, health.tts_ms_p50)
    cushion_chunks = max(1, min(6, round(p50_latency / 400)))
    
    return PlayoutAdvice(
        scaling_factor=scaling_factor,
        cushion_chunks=cushion_chunks
    )


@router.get("/buffer/history")
async def get_buffer_history(limit: int = 50) -> list[dict]:
    """Get recent buffer health history (for debugging)."""
    return list(_BUFFER_HISTORY)[-limit:]