#!/bin/bash
# Launches the ReadAloud Kokoro TTS server. Invoked ON DEMAND by the launchd
# LaunchAgent (com.readaloud.server) via socket activation — launchd owns the
# 127.0.0.1:8788 socket and starts this only when a request arrives. The server
# self-exits after an idle window (READALOUD_IDLE_MINUTES, default 15) to free
# its ~1 GB of RAM; launchd re-activates it on the next request. Safe to run by
# hand too (then it binds the port itself).
set -euo pipefail

# Resolve the repo root from this script's location so the agent is path-stable
# even if the checkout moves.
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO"

# Kokoro runs on Apple's MPS backend; a few ops still lack MPS kernels, so allow
# CPU fallback rather than crashing.
export PYTORCH_ENABLE_MPS_FALLBACK=1

# Idle window before the server self-exits to free RAM (launchd re-activates on
# the next request). Override by exporting READALOUD_IDLE_MINUTES before launch.
export READALOUD_IDLE_MINUTES="${READALOUD_IDLE_MINUTES:-15}"

# launchd_serve uses the launchd-activated socket if present, else binds
# 127.0.0.1:8788 itself.
exec "$REPO/.venv/bin/python" -m server.launchd_serve
