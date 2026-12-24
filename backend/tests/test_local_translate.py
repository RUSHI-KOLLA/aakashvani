"""Local IndicTrans2 translation router tests."""

import sys
import os

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from fastapi.testclient import TestClient

from app.main import app
from app.services import local_translate_service

client = TestClient(app)


def test_local_translate_available():
    assert local_translate_service.is_available()
    assert "kn-IN" in local_translate_service.supported_languages()


def test_local_translate_kannada():
    resp = client.post(
        "/api/v1/translate/local",
        json={"text": "Hello world, this is a test.", "target_lang": "kn-IN"},
    )
    assert resp.status_code == 200, resp.text
    data = resp.json()
    assert data["source"] == "local"
    assert data["translated_text"]
    # Kannada Unicode block U+0C80..U+0CFF
    assert any("\u0C80" <= ch <= "\u0CFF" for ch in data["translated_text"])


def test_local_translate_rejects_unsupported_language():
    resp = client.post(
        "/api/v1/translate/local",
        json={"text": "hello", "target_lang": "fr-FR"},
    )
    assert resp.status_code == 422
