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

### Run it always (auto-start at login)

So you never have to start it by hand, install it as a macOS **LaunchAgent**.
It starts at login and is relaunched automatically if it crashes:

```sh
scripts/install-launchd.sh
```

This generates `~/Library/LaunchAgents/com.readaloud.server.plist` from
`scripts/com.readaloud.server.plist.template` (filling in this checkout's
absolute paths), loads it, and waits until the server answers.

Remove it again with:

```sh
scripts/uninstall-launchd.sh
```

**Why login and not pre-login boot?** Kokoro runs on Apple's GPU (Metal/MPS),
which only exists inside a logged-in user session. A pre-login system daemon
(LaunchDaemon, running as root) can't use the GPU and would fail to load the
model — so a per-user LaunchAgent at login is the correct mechanism. With macOS
auto-login enabled, the effect is identical to "starts at boot."

### Managing the service

```sh
# Status (state + pid)
launchctl print gui/$(id -u)/com.readaloud.server | grep -E 'state|pid'

# Restart now
launchctl kickstart -k gui/$(id -u)/com.readaloud.server

# Follow the log
tail -f ~/Library/Logs/readaloud-server.log

# Is it up?
curl -s http://127.0.0.1:8788/voices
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
