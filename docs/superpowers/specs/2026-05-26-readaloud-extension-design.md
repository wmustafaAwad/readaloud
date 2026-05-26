# ReadAloud Chrome Extension — Design

**Date:** 2026-05-26
**Status:** Draft (written autonomously while user is asleep — please review in the morning)

## Goal

A Chrome MV3 extension that reads selected text aloud using a **local** TTS server, with sentence-by-sentence streaming so playback starts in seconds even for long passages, and word-level highlighting synchronized with playback.

Spec source: `userflow.md`.

## Autonomous decisions (please review)

These were forced calls because the user is asleep. Each has a one-line rationale; flag any that should be revised.

| # | Decision | Why |
|---|---|---|
| 1 | **Kokoro is the only TTS backend in v1.** VibeVoice deferred. | Kokoro has native word timing and runs fast on Mac MPS. VibeVoice realtime requires per-speaker `.pt` prompts + heavier dependencies; integrating it cleanly + a streaming UX in one overnight session is too much. The model-list JSON is still introduced so adding VibeVoice later is a one-config-line change. |
| 2 | **FastAPI server** on `127.0.0.1:8788`. | Existing project already pulls FastAPI in via `vibevoice` install; Pocket TTS in this same machine uses 8787 (port 8788 keeps us out of its way). Built-in SSE support is exactly what sentence streaming needs. |
| 3 | **SSE over WebSockets** for the audio + alignment stream. | One-way server-push fits perfectly. Browser `EventSource` is simple; no library needed. |
| 4 | **Audio chunks shipped as base64-encoded float32 PCM** (24 kHz mono). | Easier to decode in Web Audio than re-parsing WAV/MP3 per chunk; no encoder needed server-side. ~200 KB per second is fine over loopback. |
| 5 | **Word highlighting via per-word `<span>` wrap on the selection range.** | Lets us toggle a class on a single element when its `start` ≤ currentTime < `end`. Cleanup-on-stop reverses the wrap. |
| 6 | **Shadow DOM for the media player.** | Wikipedia (and most sites) have aggressive CSS; isolating the player in a closed shadow root prevents cascade conflicts. |
| 7 | **Settings in `chrome.storage.local`** (not `sync`). | Avoids account-tied storage problems during testing; the user can swap later. |
| 8 | **No model-switching UI in v1.** | Single model = single voice list. Hooks are present in the protocol so adding the dropdown later doesn't reshape the API. |
| 9 | **Playwright with `chromium.launchPersistentContext`** to test on Wikipedia. | This is the only documented way to load an MV3 extension in Playwright. Context-menu clicks aren't fully Playwright-supported — the test will trigger the read-aloud via the extension's message API rather than via the actual right-click menu. |
| 10 | **Cold-start UX is a non-blocking toast inside the player**, not a draggable popover. | A draggable popover is over-budget for v1. The toast tells the user "loading model…" then "ready", which covers the same need. |
| 11 | **Keep-warm uses a single timer in the server**, not a separate watchdog process. | Simpler. Fires every 30 s, drops the model if idle ≥ `keep_warm_minutes`. |
| 12 | **Time-left heuristic taken literally from the spec**: `(60/183 + 60/current_wpm)/2 * words_left` seconds. | The spec formula was written in minutes-units that don't normalize, but the *intent* is clearly the 50/50 average between fixed-baseline-wpm and observed-wpm. I'm preserving that intent in seconds. |

## High-level architecture

```
┌─────────────────────────────────┐                ┌────────────────────────────────────┐
│ Chrome Extension                │                │ Local FastAPI server (127.0.0.1:8788) │
│                                 │                │                                    │
│ background.js                   │                │ /tts/stream  (POST, SSE)           │
│   • context menu                │ <───────────►  │   per-sentence:                    │
│   • port to content scripts     │     SSE        │     { audio, words, idx }          │
│                                 │                │ /model/status (GET)                │
│ content.js (per tab)            │                │ /voices (GET)                      │
│   • text-selection capture      │                │                                    │
│   • DOM word-wrap (Range API)   │                │ kokoro_engine                      │
│   • Web Audio playback queue    │                │   • sentence splitter              │
│   • player UI (shadow DOM)      │                │   • Kokoro pipeline                │
│   • word highlighter            │                │   • word-timing extraction         │
│                                 │                │   • keep-warm timer                │
│ options.html                    │                │                                    │
│   • settings form               │                │                                    │
└─────────────────────────────────┘                └────────────────────────────────────┘
```

## Server: file structure

```
server/
├── app.py                  FastAPI app + routes
├── engine.py               KokoroEngine: model lifecycle + sentence streaming
├── sentence_splitter.py    text → list[sentence] honoring delimiter + max words
└── schemas.py              pydantic models for request/response
```

### Endpoints

#### `POST /tts/stream` (SSE response)
Request body:
```json
{
  "text": "long string to read",
  "voice": "af_heart",
  "model": "kokoro",
  "sentence_delimiter": ".",
  "max_sentence_word_count": 50,
  "num_initial_sentences": 3
}
```
Server-Sent Events emitted, in order:
```
event: status
data: {"phase": "model_loading"}

event: status
data: {"phase": "model_ready"}

event: sentence
data: {"idx": 0, "text": "The quick brown fox.", "sample_rate": 24000,
       "audio_b64": "<base64 float32 LE bytes>",
       "words": [{"text": "The", "start": 0.25, "end": 0.325}, ...]}

event: sentence
data: {... idx: 1 ...}
... etc
event: done
data: {}
```

#### `GET /model/status`
`{ "loaded": true, "model": "kokoro", "last_used_ts": 1234567890 }`

#### `GET /voices`
`{ "kokoro": ["af_heart", "af_bella", "am_adam", ...], "vibevoice": [] }`

### Sentence splitter behavior

- Split on `sentence_delimiter` (default `.`). Treat `!` and `?` as implicit delimiters too — they're always sentence-enders even if the user only configured `.`.
- After splitting, enforce `max_sentence_word_count` by re-splitting any over-long chunk on the nearest word boundary.
- Preserve punctuation in the sentence text (so TTS gets natural prosody) but strip from words returned in alignment.

### Engine: cold-start + keep-warm

- `KokoroEngine.ensure_loaded()` loads the model lazily on first sentence.
- A background asyncio task fires every 30 s; if `now - last_used_ts > keep_warm_minutes * 60`, `del self._pipeline` and `gc.collect()`.
- During load, send `event: status / phase: model_loading` to the SSE client; flip to `model_ready` once loaded.

## Extension: file structure

```
extension/
├── manifest.json           MV3 manifest
├── background.js           service worker, context menu, port broker
├── content/
│   ├── content.js          per-tab, wired by manifest content_scripts
│   ├── player.js           media-player UI (shadow DOM)
│   ├── highlighter.js      word-span wrapping + class toggling
│   └── styles.css          player styling (loaded into shadow root)
├── options/
│   ├── options.html
│   └── options.js
├── popup/
│   ├── popup.html          (custom read aloud overrides)
│   └── popup.js
└── icons/                  16/48/128 placeholder icons
```

### manifest.json (excerpt)

```jsonc
{
  "manifest_version": 3,
  "name": "ReadAloud",
  "version": "0.1.0",
  "permissions": ["contextMenus", "storage", "activeTab", "scripting"],
  "host_permissions": ["http://127.0.0.1:8788/*"],
  "background": { "service_worker": "background.js" },
  "content_scripts": [
    { "matches": ["<all_urls>"], "js": ["content/highlighter.js","content/player.js","content/content.js"] }
  ],
  "options_ui": { "page": "options/options.html", "open_in_tab": true },
  "action": { "default_popup": "popup/popup.html" }
}
```

### Background script responsibilities

- Register two `contextMenus` items: parent `"ReadAloud"` → children `"Read aloud"`, `"Custom read aloud"`.
- On click, read selection (via the standard MV3 `info.selectionText`) and post a message to the active tab's content script: `{ cmd: "start", text, settings, custom: bool }`.
- If `custom`, open the options popup first, await its returned settings, then post.

### Content script responsibilities

1. Receive `start` from background.
2. Find the user's selection in the current DOM. Walk the Range, wrap each word in `<span class="ra-word" data-w="N">word</span>` using the Range API + `surroundContents` (with fallback splitting for cross-element ranges).
3. Mount the player UI: a `<div id="ra-player-host">` whose Shadow Root contains the player HTML/CSS. Position `fixed; top:0; left:0; right:0; z-index:2147483647`.
4. Open an EventSource to `http://127.0.0.1:8788/tts/stream` with the settings as JSON body. *Note: native `EventSource` is GET-only;* we use `fetch()` + manual SSE parsing for POST.
5. For each `sentence` event:
   - Decode `audio_b64` → Float32Array → `AudioBuffer` (24 kHz mono).
   - Schedule it in a Web Audio queue: keep a "scheduled-until" timestamp; each new buffer starts at exactly that time. Push the buffer's words (with absolute start times) onto an alignment queue.
   - If this is sentence ≥ `num_initial_sentences` and audio context has been started yet, start playback.
6. Run a `requestAnimationFrame` loop that:
   - Computes current playback time `audioCtx.currentTime - playbackStartTime`.
   - Finds the matching word in the alignment queue → toggles `.ra-word--active` class on its span.
   - Updates time, word counter, total-time estimate.
7. On stop, tear down: stop audio, remove spans (unwrap), close EventSource, remove player.

### Player UI (shadow DOM)

Buttons: ⏵ Play / ⏸ Pause / ⏹ Stop. Speed dropdown (1×–2.5×, step 0.25). Volume button (click → vertical slider). Time `mm:ss / mm:ss` (auto-promotes to `h:mm:ss` past 1h). Word counter `N words`. A "Buffering…" indicator that blinks when the playback queue is empty.

Volume is set via a `GainNode` between source and `audioCtx.destination`. Speed is `AudioBufferSourceNode.playbackRate` — note that this also shifts pitch (unavoidable without a phase vocoder; matches the spec).

### Options page

Form-driven, posts to `chrome.storage.local.set(...)`. Two buttons: "Save settings" (green), "Reset to defaults" (red). Fields exactly per `userflow.md`:
- Word highlighting: color picker + opacity slider, or "off"
- Full-text highlighting: color picker + opacity slider, or "off"
- `keep_warm_time`: number input, min 1, default 15
- Player location: `up`/`below` radio
- `num_initial_sentences`: number input, default 3
- `voice`: dropdown populated from `/voices` at page load
- `model`: dropdown (only `kokoro` enabled in v1)
- `sentence_delimiter`: text input, default `.`
- `max_sentence_word_count`: number input, default 50

### Defaults

Defined in one file (`extension/defaults.js`), imported by everything that reads settings. Listed verbatim in the morning-review section below.

## Testing strategy

**Playwright test on Wikipedia**, in `tests/e2e/wikipedia_readaloud.spec.ts` (Node + TS for Playwright's idiomatic shape).

Approach:
1. Launch persistent context with `--load-extension=./extension` and `--disable-extensions-except=./extension`.
2. Wait for the service worker to register (poll `chrome://extensions` via `chrome.management` is not exposed to test; instead, navigate to a test page that messages the extension, and wait for a reply).
3. Navigate to `https://en.wikipedia.org/wiki/Computer`.
4. Programmatically select the first `<p>` of the article (via `page.evaluate` and Selection API), since Playwright can't reliably simulate OS-level right-click menus.
5. Trigger read-aloud by either:
   - Sending a `chrome.runtime.sendMessage` from `page.evaluate` (only works if the extension's content script exposes a global trigger — we'll add one for tests, behind a flag).
6. Assert:
   - Player element appears in shadow DOM within 8 s.
   - `<span class="ra-word">` elements exist in the selection.
   - Within 15 s (cold start + initial sentences), at least one span has class `ra-word--active`.
   - After 30 s, the word counter increments.

Audio output isn't directly verifiable from Playwright; we infer playback via the active-word advancing. The local server is started by the test fixture (subprocess) and torn down after.

## Error handling

| Failure | Behavior |
|---|---|
| Server not running | Content script's `fetch` rejects; player shows "Server not running. Start `python -m server.app`." and aborts. |
| Model load fails | SSE emits `event: error / data: {message}`. Player shows the message, removes itself. |
| Audio context blocked (autoplay policy) | First-sentence callback calls `audioCtx.resume()` from the click that triggered the menu — preserves the user gesture. If that fails, player shows a single "Click ⏵ to start" overlay. |
| Selection lost mid-playback | Highlighting silently no-ops on missing spans; audio continues. |
| User closes tab | Service worker keeps the SSE alive but with no consumer — server eventually times out and drops the stream after 60 s. |

## Out of scope (defer to morning)

- VibeVoice integration (model exists, but no UI to switch)
- Draggable cold-start popover (replaced with toast)
- Streaming via `MediaSource` instead of Web Audio (more complex, no win for our use case)
- Volume slider polish (animation)
- Anything beyond English (Kokoro supports more languages but the picker is v1.5)
- Highlighting in iframes
- Persistent playback across page navigation
- Linting/formatting setup beyond what's already in repo

## Default settings (for review)

```js
export const DEFAULTS = {
  word_highlight:  { enabled: true,  color: "#fff176", opacity: 0.8 },
  full_highlight:  { enabled: false, color: "#b3e5fc", opacity: 0.25 },
  keep_warm_minutes: 15,
  player_location: "up",
  num_initial_sentences: 3,
  voice: "af_heart",
  model: "kokoro",
  sentence_delimiter: ".",
  max_sentence_word_count: 50,
  server_url: "http://127.0.0.1:8788",
};
```

## Open questions (left as TODOs in code where I had to guess)

1. **Pause vs. Stop semantics.** The spec says Stop "restarts audio generation when Play is pressed again". I'm treating Pause as "freeze audio context, retain queue" and Stop as "tear down, will re-request from server on next Play". Confirm.
2. **Word counter** — counts spoken words (advanced) or read-so-far words (in current sentence)? I'm using *spoken so far* (count of words whose `end < currentTime`). Confirm.
3. **Selection across iframes** (Wikipedia uses none of these, but some sites do) — out of scope.
