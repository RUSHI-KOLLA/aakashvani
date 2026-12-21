"""Run from backend with venv/bin/python -m pytest tests/test_speech_features.py."""
import numpy as np

from app.services.asr_service import ASRService
from app.services.speech_features import describe


def test_voiced_and_silent_samples():
    assert not describe(np.zeros(16000))
    for hz in (105, 210):
        audio = np.sin(2 * np.pi * hz * np.arange(16000) / 16000)
        assert abs(describe(audio)["pitch_hz"] - hz) < 2
        assert abs(describe(audio)["level_db"] - describe(audio * 0.5)["level_db"] - 6) < 0.2


def test_idle_release_and_rearm():
    service = ASRService()
    service._idle_seconds = 0.25
    service._model = object()
    service._decode = lambda *_: {}
    service.transcribe(b"")
    first = service._idle_timer
    service.transcribe(b"")
    assert first.finished.is_set()
    assert service._model is not None
    service._idle_timer.join(timeout=2)
    assert service._model is None
    assert service._idle_timer is None
