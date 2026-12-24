#!/usr/bin/env bash
# Usage: ./scripts/setup-local.sh [--asr]
set -euo pipefail
cd "$(dirname "$0")/../backend"
requirements=(-r requirements.txt)
case "${1:-}" in
  --asr) requirements+=(-r requirements-asr.txt) ;;
  '') ;;
  *) echo "Usage: $0 [--asr]" >&2; exit 2 ;;
esac
if [[ ! -x venv/bin/python ]]; then
  "${PYTHON:-python3}" -m venv venv
fi
venv/bin/python -m pip install -c requirements-constraints.txt "${requirements[@]}"
venv/bin/python -m pip check
venv/bin/python -c 'from app.main import app; import piper, bhashantar'
echo 'Setup complete. Run ./scripts/start-backend.sh from the project root.'
