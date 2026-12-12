"""Indic Tiny TTS (Kannada) router tests."""

import base64
import sys
import os

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from fastapi.testclient import TestClient

from app.main import app
from app.services import indic_tiny_tts_service

client = TestClient(app)


def test_indic_model_assets_present():
    assert indic_tiny_tts_service.is_available(), "Kannada model assets must be installed"
    assert "kn-IN" in indic_tiny_tts_service.supported_languages()


def test_indic_tts_endpoint_shape(monkeypatch):
    monkeypatch.setattr(
        indic_tiny_tts_service,
        "synthesize",
        lambda text, language="kn-IN", voice="female": (b"RIFF-test-wav", 1.5),
    )
    resp = client.post(
        "/api/v1/tts/indic",
        json={"text": "ನಮಸ್ಕಾರ", "target_lang": "kn-IN"},
    )
    assert resp.status_code == 200, resp.text
    data = resp.json()
    assert data["status"] == "success"
    assert data["mode"] == "indic"
    assert data["language_code"] == "kn-IN"
    assert data["duration_seconds"] == 1.5
    assert base64.b64decode(data["audio_base64"]) == b"RIFF-test-wav"


def test_indic_tts_rejects_unsupported_language():
    resp = client.post(
        "/api/v1/tts/indic",
        json={"text": "hello", "target_lang": "te-IN"},
    )
    assert resp.status_code == 503
    detail = resp.json()["detail"]
    assert detail["indic_voice_missing"] == "te-IN"
    assert "kn-IN" in detail["supported"]


def test_indic_tts_real_synthesis():
    """End-to-end: the real ONNX model produces non-empty 24 kHz WAV audio."""
    wav, duration = indic_tiny_tts_service.synthesize("ನಮಸ್ಕಾರ", "kn-IN")
    assert wav[:4] == b"RIFF"
    assert duration > 0.1
