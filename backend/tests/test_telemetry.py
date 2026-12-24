"""Telemetry router unit tests."""

import sys
import os
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

from fastapi.testclient import TestClient
from app.main import app

client = TestClient(app)

def test_telemetry_buffer_ingest():
    """Test buffer health ingest endpoint."""
    payload = {
        "depth": 2,
        "underruns": 1,
        "translation_ms_p50": 800,
        "tts_ms_p50": 600,
        "late_ms": 50
    }
    response = client.post("/api/v1/telemetry/buffer", json=payload)
    assert response.status_code == 200, f"Expected 200, got {response.status_code}: {response.text}"
    data = response.json()
    assert "scaling_factor" in data
    assert "cushion_chunks" in data
    # pressure = 1 + max(0, 3-2) = 2
    # scaling = 1.0 - min(0.05, 0.01*2) = 0.98
    assert data["scaling_factor"] == 0.98
    # cushion = round(800/400) = 2
    assert data["cushion_chunks"] == 2
    print("✓ test_telemetry_buffer_ingest passed")

def test_telemetry_buffer_scaling_floor():
    """Test scaling factor floors at 0.95."""
    payload = {
        "depth": 0,
        "underruns": 5,
        "translation_ms_p50": 2000,
        "tts_ms_p50": 1800,
        "late_ms": 500
    }
    response = client.post("/api/v1/telemetry/buffer", json=payload)
    assert response.status_code == 200
    data = response.json()
    # pressure = 5 + max(0, 3-0) = 8
    # scaling = 1.0 - min(0.05, 0.08) = 0.95 (floored)
    assert data["scaling_factor"] == 0.95
    print("✓ test_telemetry_buffer_scaling_floor passed")

def test_telemetry_buffer_no_pressure():
    """Test no pressure gives scaling 1.0."""
    payload = {
        "depth": 5,
        "underruns": 0,
        "translation_ms_p50": 200,
        "tts_ms_p50": 150,
        "late_ms": 0
    }
    response = client.post("/api/v1/telemetry/buffer", json=payload)
    assert response.status_code == 200
    data = response.json()
    # pressure = 0 + max(0, 3-5) = 0
    # scaling = 1.0 - min(0.05, 0) = 1.0
    assert data["scaling_factor"] == 1.0
    # cushion = round(200/400) = 1 (min 1)
    assert data["cushion_chunks"] == 1
    print("✓ test_telemetry_buffer_no_pressure passed")

def test_telemetry_buffer_cushion_bounds():
    """Test cushion clamps to [1, 6]."""
    # High latency -> cushion = 6 (max)
    payload = {
        "depth": 3,
        "underruns": 0,
        "translation_ms_p50": 3000,
        "tts_ms_p50": 2800,
        "late_ms": 0
    }
    response = client.post("/api/v1/telemetry/buffer", json=payload)
    assert response.status_code == 200
    data = response.json()
    # cushion = round(3000/400) = 7.5 -> 8, clamped to 6
    assert data["cushion_chunks"] == 6
    print("✓ test_telemetry_buffer_cushion_bounds (max) passed")

    # Low latency -> cushion = 1 (min)
    payload = {
        "depth": 3,
        "underruns": 0,
        "translation_ms_p50": 100,
        "tts_ms_p50": 50,
        "late_ms": 0
    }
    response = client.post("/api/v1/telemetry/buffer", json=payload)
    assert response.status_code == 200
    data = response.json()
    # cushion = round(100/400) = 0.25 -> 0, clamped to 1
    assert data["cushion_chunks"] == 1
    print("✓ test_telemetry_buffer_cushion_bounds (min) passed")

def test_telemetry_history():
    """Test history endpoint returns recent samples."""
    # First clear by making a few requests
    for i in range(3):
        client.post("/api/v1/telemetry/buffer", json={
            "depth": i, "underruns": 0, "translation_ms_p50": 100, "tts_ms_p50": 100, "late_ms": 0
        })
    
    response = client.get("/api/v1/telemetry/buffer/history?limit=2")
    assert response.status_code == 200
    data = response.json()
    assert len(data) == 2
    print("✓ test_telemetry_history passed")

def test_telemetry_validation():
    """Test request validation."""
    # Missing required field
    response = client.post("/api/v1/telemetry/buffer", json={
        "depth": 2, "underruns": 1
        # missing translation_ms_p50, tts_ms_p50, late_ms
    })
    assert response.status_code == 422
    print("✓ test_telemetry_validation passed")

if __name__ == "__main__":
    test_telemetry_buffer_ingest()
    test_telemetry_buffer_scaling_floor()
    test_telemetry_buffer_no_pressure()
    test_telemetry_buffer_cushion_bounds()
    test_telemetry_history()
    test_telemetry_validation()
    print("\n✅ All telemetry tests passed!")