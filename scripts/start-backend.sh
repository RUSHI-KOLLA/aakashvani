#!/bin/bash
# Start the AakashVani backend (FastAPI + Piper TTS + local translate).
# The extension cannot dub anything unless this runs on 127.0.0.1:8000.
set -euo pipefail
cd "$(dirname "$0")/../backend"
if [ ! -d venv ]; then
  echo "venv not found at backend/venv — create it first (python3 -m venv venv && venv/bin/pip install -r requirements.txt)"
  exit 1
fi
echo "Starting AakashVani backend on 127.0.0.1:8000 (Ctrl+C to stop)..."
exec ./venv/bin/uvicorn app.main:app --host 127.0.0.1 --port 8000
