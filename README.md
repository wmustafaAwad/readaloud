# ReadAloud

Reads selected text (and PDFs) aloud with synchronized word-level highlighting.
A Chrome extension (`extension/`) streams sentence-by-sentence audio + word
alignment from a local FastAPI + Kokoro TTS server (`server/`).

## Server

The extension talks to a local server at `http://127.0.0.1:8788`. If it's not
running, the extension shows **"server not reachable / Failed to fetch."**

### One-time setup

```sh
python3.12 -m venv .venv
.venv/bin/pip install -r requirements.txt
```

### Run it once (foreground)

```sh
scripts/run-server.sh
```

Serves on `127.0.0.1:8788`; Ctrl-C to stop. Good for development.

### Run it on demand (auto-start, auto-stop to free RAM)

So you never have to start it by hand — and it doesn't sit idle eating RAM —
install it as an **on-demand macOS LaunchAgent**:

```sh
scripts/install-launchd.sh
```

How it works (socket activation): launchd owns `127.0.0.1:8788` and starts the
server **only when the extension actually connects**. The server then self-exits
after `READALOUD_IDLE_MINUTES` of inactivity (default 15) — freeing its ~1 GB of
RAM — and launchd re-activates it automatically on the next read. So:

- **Idle:** nothing running, no RAM used; launchd just holds the socket.
- **First read after idle:** a few-second cold start (model load), then normal.
- **Active:** stays up; the idle timer resets on every request.

This generates `~/Library/LaunchAgents/com.readaloud.server.plist` from
`scripts/com.readaloud.server.plist.template` (filling in this checkout's paths)
and confirms the on-demand start works. Remove it with
`scripts/uninstall-launchd.sh`.

**Why in-process model eviction isn't enough:** on Apple's MPS backend the
model's ~1 GB doesn't return to the OS when freed in-process (the torch/Metal
allocator keeps it). Only exiting the process reclaims it — hence self-exit +
socket re-activation rather than a long-lived server that unloads the model.

**Why a per-user LaunchAgent (not a root LaunchDaemon):** Kokoro runs on the
GPU (Metal/MPS), which only exists inside a logged-in user session.

### Managing the service

```sh
# Status (state + pid; usually "not running" when idle — that's expected)
launchctl print gui/$(id -u)/com.readaloud.server | grep -E 'state|pid'

# Force it up now (normally unnecessary — a read auto-starts it)
curl -s http://127.0.0.1:8788/voices

# Follow the log
tail -f ~/Library/Logs/readaloud-server.log

# Use a different idle window (e.g. 5 min): edit run-server.sh's
# READALOUD_IDLE_MINUTES default, then re-run scripts/install-launchd.sh
```

## Extension

Load `extension/` as an unpacked extension at `chrome://extensions` (Developer
mode → Load unpacked). For local PDFs, also enable **"Allow access to file
URLs"** for the extension.

## Tests

- End-to-end (Playwright): `cd tests/e2e && npx playwright test`
  - Runs **headless by default** (Chromium's new headless mode — no windows
    pop up, no focus stolen) while still exercising the MV3 extension and real
    `<audio>` playback. To watch a run in a real window, set `HEADED=1`:
    `HEADED=1 npx playwright test speed_and_nav`.
  - **Audio is muted by default** in headless runs. The tests really do play
    audio (it's how they verify playback), which is eerie with no window — so
    the test Chromium is launched with `--mute-audio`, silencing **only that
    browser instance** (not your device volume, real Chrome, or other apps).
    Playback still progresses — `currentTime` advances and `ended` fires — so
    tests pass; you just don't hear it. Default: muted when headless, audible
    when `HEADED=1`. Force either way with `MUTE=1` (silent) or `MUTE=0` (hear
    it), e.g. `MUTE=0 HEADED=1 npx playwright test speed_and_nav`.
  - Launch config (headless + mute) lives in `tests/e2e/launch.ts`.
- Sentence splitter (unittest): `.venv/bin/python tests/test_sentence_splitter.py`
