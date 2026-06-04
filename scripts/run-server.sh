#!/bin/bash
# Launches the ReadAloud Kokoro TTS server. Invoked by the launchd LaunchAgent
# (com.readaloud.server) at login and kept alive across crashes. Safe to run by
# hand too: `scripts/run-server.sh`.
set -euo pipefail

# Resolve the repo root from this script's location so the agent is path-stable
# even if the checkout moves.
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO"

# Kokoro runs on Apple's MPS backend; a few ops still lack MPS kernels, so allow
# CPU fallback rather than crashing.
export PYTORCH_ENABLE_MPS_FALLBACK=1

# Bind to loopback only — the extension talks to 127.0.0.1:8788.
exec "$REPO/.venv/bin/python" -m uvicorn server.app:app \
  --host 127.0.0.1 \
  --port 8788 \
  --log-level info
