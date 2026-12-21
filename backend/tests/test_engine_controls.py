"""Offline regression checks. No model downloads, credentials or inference."""
from fastapi.testclient import TestClient

from app.main import app
from app.services import piper_models


def test_origin_and_request_limits():
    client = TestClient(app)
    path = "/api/v1/asr"
    blocked = client.post(path, headers={"origin": "https://www.youtube.com"}, json={})
    assert blocked.status_code == 403
    invalid = client.post(path, headers={"origin": "chrome-extension://sample"}, json={})
    assert invalid.status_code == 422
    oversized = client.post(path, json={"audio": "A" * 1_800_000})
    assert oversized.status_code == 422
    assert oversized.json()["detail"]["code"] == "audio_too_large"
    assert client.post("/api/v1/tts/piper", content=b"x" * 1_800_000).status_code == 413


def test_voice_files(tmp_path):
    path = tmp_path / "sample"
    path.write_bytes(b"truncated")
    assert not piper_models._valid_voice_file(path, "te_IN-maya-medium.onnx", "te-IN")
    path.write_text('{"language":{"family":"hi"}}')
    assert not piper_models._valid_voice_file(path, "sample.json", "ml-IN")
    assert piper_models._valid_voice_file(path, "sample.json", "hi-IN")
