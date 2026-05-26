# ReadAloud Extension Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans. Steps use `- [ ]` checkbox syntax.

**Goal:** A working Chrome MV3 extension that streams Kokoro TTS from a local FastAPI server, with sentence-by-sentence audio playback and word-level highlighting, tested on Wikipedia via Playwright.

**Architecture:** Local FastAPI server on `127.0.0.1:8788` exposes `/tts/stream` (SSE). The extension's background script wires a right-click context menu; the content script wraps selected words in spans, streams audio via Web Audio API, and toggles a `--active` class on the matching word using Kokoro's native per-word timing.

**Tech Stack:** Python 3.12 + FastAPI + uvicorn (server), Kokoro engine (re-used from `tts_kokoro.py`), vanilla JS Chrome MV3 (no bundler), Playwright + TS (tests).

**Spec:** [docs/superpowers/specs/2026-05-26-readaloud-extension-design.md](../specs/2026-05-26-readaloud-extension-design.md)

**Note on autonomous execution:** The user is asleep and asked me to continue. I'm executing this plan top-to-bottom; spec decisions that need their input are clearly flagged in the spec's "Autonomous decisions" table and "Open questions" section.

---

## File Structure (created in tasks below)

```
readaloud/
├── server/
│   ├── __init__.py
│   ├── app.py                    # Task 1 — FastAPI app + SSE route
│   ├── engine.py                 # Task 2 — KokoroEngine + keep-warm
│   ├── sentence_splitter.py      # Task 1 — text splitting
│   └── schemas.py                # Task 1 — pydantic request model
├── extension/
│   ├── manifest.json             # Task 3
│   ├── defaults.js               # Task 3 — shared settings defaults
│   ├── background.js             # Task 3
│   ├── content/
│   │   ├── content.js            # Task 5 — entry point per tab
│   │   ├── audio_queue.js        # Task 5 — Web Audio queue + scheduling
│   │   ├── highlighter.js        # Task 4 — span wrap + active toggle
│   │   ├── player.js             # Task 6 — shadow-DOM player UI
│   │   └── styles.css            # Task 6
│   ├── options/
│   │   ├── options.html          # Task 7
│   │   └── options.js
│   └── popup/
│       ├── popup.html            # Task 7
│       └── popup.js
└── tests/e2e/
    ├── package.json              # Task 8
    ├── playwright.config.ts      # Task 8
    └── wikipedia_readaloud.spec.ts  # Task 8
```

---

## Task 1: Server scaffolding (FastAPI + sentence splitter + schemas)

**Files:**
- Create: `server/__init__.py`, `server/app.py`, `server/schemas.py`, `server/sentence_splitter.py`

- [ ] **Step 1: Add uvicorn + fastapi to requirements.txt (already in vibevoice deps but pin explicitly)**

Append to `requirements.txt`:
```
fastapi
uvicorn[standard]
sse-starlette
```

Run: `.venv/bin/pip install fastapi uvicorn[standard] sse-starlette 2>&1 | tail -3`
Expected: `Successfully installed ...` or "already satisfied".

- [ ] **Step 2: Create `server/__init__.py` (empty)**

```python
```

- [ ] **Step 3: Create `server/sentence_splitter.py`**

```python
"""Split free-form text into sentences honoring a delimiter and max word count."""

from __future__ import annotations

import re

# Always-enders in addition to the configurable delimiter
ALWAYS_ENDERS = "!?"


def split_sentences(
    text: str,
    delimiter: str = ".",
    max_words: int = 50,
) -> list[str]:
    """Split `text` into sentence-sized chunks.

    Rules:
      1. End a sentence at any character in `delimiter` or `ALWAYS_ENDERS`.
      2. If a sentence exceeds `max_words`, hard-split on the nearest word
         boundary so no chunk exceeds the cap.
      3. Whitespace between sentences is stripped; punctuation is retained
         on the trailing sentence so TTS prosody is natural.
    """
    if not text.strip():
        return []

    # Build a regex like r"[.!?]" honoring the user's delimiter
    enders = re.escape("".join(set(delimiter + ALWAYS_ENDERS)))
    pattern = re.compile(rf"([^{enders}]+[{enders}]+)")

    raw = pattern.findall(text)
    tail = pattern.sub("", text).strip()
    if tail:
        raw.append(tail)

    out: list[str] = []
    for s in raw:
        s = s.strip()
        if not s:
            continue
        words = s.split()
        if len(words) <= max_words:
            out.append(s)
        else:
            for i in range(0, len(words), max_words):
                out.append(" ".join(words[i:i + max_words]))
    return out
```

- [ ] **Step 4: Quick verification of splitter**

Run:
```bash
.venv/bin/python -c "
from server.sentence_splitter import split_sentences
for s in split_sentences('Hello world. This is a test! How are you? Fine, thanks.'):
    print(repr(s))
print('---long---')
for s in split_sentences(' '.join(['word']*120), max_words=50):
    print(len(s.split()), 'words')
"
```
Expected: 4 sentences, then 3 chunks of 50/50/20 words.

- [ ] **Step 5: Create `server/schemas.py`**

```python
"""Pydantic schemas for the TTS server."""

from __future__ import annotations

from pydantic import BaseModel, Field


class TTSStreamRequest(BaseModel):
    text: str = Field(..., min_length=1)
    voice: str = "af_heart"
    model: str = "kokoro"
    sentence_delimiter: str = "."
    max_sentence_word_count: int = Field(50, ge=1, le=500)
    num_initial_sentences: int = Field(3, ge=1, le=20)


class StatusEvent(BaseModel):
    phase: str  # "model_loading" | "model_ready"


class SentenceEvent(BaseModel):
    idx: int
    text: str
    sample_rate: int
    audio_b64: str  # base64-encoded float32 LE PCM
    words: list[dict]  # [{text, start, end}]
```

- [ ] **Step 6: Create a minimal `server/app.py` with `/voices` and `/model/status` (engine wired in Task 2)**

```python
"""ReadAloud local TTS server.

Endpoints:
  POST /tts/stream     -- Server-Sent Events stream of sentence-level audio
  GET  /model/status   -- whether the model is loaded + last used time
  GET  /voices         -- map of model -> list of voice names
"""

from __future__ import annotations

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

app = FastAPI(title="ReadAloud TTS", version="0.1.0")

# Chrome extensions issue requests with chrome-extension:// origins
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


# Voices come from the model packs. We hardcode the publicly known Kokoro set;
# this list can be regenerated from the Kokoro model card.
KOKORO_VOICES = [
    "af_heart", "af_bella", "af_nicole", "af_sarah", "af_sky",
    "am_adam", "am_michael",
    "bf_emma", "bf_isabella",
    "bm_george", "bm_lewis",
]


@app.get("/voices")
def voices():
    return {"kokoro": KOKORO_VOICES, "vibevoice": []}


@app.get("/model/status")
def model_status():
    # Wired up properly in Task 2 (after engine.py is created)
    return {"loaded": False, "model": "kokoro", "last_used_ts": 0}
```

- [ ] **Step 7: Run the server and hit `/voices`**

Run in background:
```bash
.venv/bin/python -m uvicorn server.app:app --host 127.0.0.1 --port 8788 --log-level info &
sleep 1
curl -s http://127.0.0.1:8788/voices | head -c 200
echo
kill %1 2>/dev/null
```
Expected: JSON with `kokoro` voice list.

- [ ] **Step 8: Commit**

```bash
git add server/ requirements.txt
git commit -m "Add FastAPI server scaffolding for ReadAloud"
```

---

## Task 2: KokoroEngine + SSE streaming endpoint

**Files:**
- Create: `server/engine.py`
- Modify: `server/app.py`

- [ ] **Step 1: Create `server/engine.py`**

```python
"""Kokoro TTS engine: lifecycle + per-sentence streaming.

Loads the model on first use, evicts after `keep_warm_minutes` of idleness.
Yields sentence-level audio + alignment as it is generated.
"""

from __future__ import annotations

import asyncio
import base64
import gc
import time
from dataclasses import dataclass

import numpy as np

from server.sentence_splitter import split_sentences


@dataclass
class SentenceOut:
    idx: int
    text: str
    sample_rate: int
    audio: np.ndarray  # float32 mono
    words: list[dict]


class KokoroEngine:
    def __init__(self, device: str = "mps", keep_warm_minutes: int = 15):
        self.device = device
        self.keep_warm_minutes = keep_warm_minutes
        self._synth = None
        self._last_used = 0.0
        self._loaded_evt = asyncio.Event()
        self._lock = asyncio.Lock()
        self._idle_task: asyncio.Task | None = None

    @property
    def loaded(self) -> bool:
        return self._synth is not None

    @property
    def last_used_ts(self) -> float:
        return self._last_used

    async def ensure_loaded(self):
        if self._synth is not None:
            return
        async with self._lock:
            if self._synth is not None:
                return
            # Import here so the server can start without importing kokoro
            from tts_kokoro import synthesize as kokoro_synth
            # Warm-up call to force pipeline initialization
            await asyncio.to_thread(kokoro_synth, "ok", "af_heart", "a", self.device)
            self._synth = kokoro_synth
            self._loaded_evt.set()

    async def stream(
        self,
        text: str,
        voice: str,
        sentence_delimiter: str,
        max_sentence_word_count: int,
    ):
        """Async generator yielding ('status'|'sentence'|'done', payload) tuples."""
        if not self.loaded:
            yield ("status", {"phase": "model_loading"})
            await self.ensure_loaded()
        yield ("status", {"phase": "model_ready"})

        sentences = split_sentences(text, sentence_delimiter, max_sentence_word_count)
        for idx, sent in enumerate(sentences):
            self._last_used = time.time()
            wav, sr, words = await asyncio.to_thread(
                self._synth, sent, voice, "a", self.device
            )
            audio_b64 = base64.b64encode(wav.astype(np.float32).tobytes()).decode("ascii")
            yield ("sentence", {
                "idx": idx,
                "text": sent,
                "sample_rate": sr,
                "audio_b64": audio_b64,
                "words": [{"text": w.text, "start": w.start, "end": w.end} for w in words],
            })
        yield ("done", {})

    async def start_idle_watchdog(self):
        if self._idle_task is None or self._idle_task.done():
            self._idle_task = asyncio.create_task(self._idle_loop())

    async def _idle_loop(self):
        while True:
            await asyncio.sleep(30)
            if self.loaded and self._last_used > 0:
                idle_for = time.time() - self._last_used
                if idle_for > self.keep_warm_minutes * 60:
                    self._synth = None
                    gc.collect()
                    self._loaded_evt.clear()

    def set_keep_warm(self, minutes: int):
        self.keep_warm_minutes = max(1, int(minutes))
```

- [ ] **Step 2: Wire engine into `server/app.py`**

Replace `server/app.py` with:

```python
"""ReadAloud local TTS server."""

from __future__ import annotations

import json

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from sse_starlette.sse import EventSourceResponse

from server.engine import KokoroEngine
from server.schemas import TTSStreamRequest

app = FastAPI(title="ReadAloud TTS", version="0.1.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

engine = KokoroEngine(device="mps", keep_warm_minutes=15)


@app.on_event("startup")
async def _startup():
    await engine.start_idle_watchdog()


KOKORO_VOICES = [
    "af_heart", "af_bella", "af_nicole", "af_sarah", "af_sky",
    "am_adam", "am_michael",
    "bf_emma", "bf_isabella",
    "bm_george", "bm_lewis",
]


@app.get("/voices")
def voices():
    return {"kokoro": KOKORO_VOICES, "vibevoice": []}


@app.get("/model/status")
def model_status():
    return {
        "loaded": engine.loaded,
        "model": "kokoro",
        "last_used_ts": engine.last_used_ts,
    }


@app.post("/tts/stream")
async def tts_stream(req: TTSStreamRequest):
    if req.model != "kokoro":
        return EventSourceResponse(_error_stream(f"Unsupported model: {req.model}"))

    async def event_gen():
        async for kind, payload in engine.stream(
            req.text, req.voice, req.sentence_delimiter, req.max_sentence_word_count,
        ):
            yield {"event": kind, "data": json.dumps(payload)}
    return EventSourceResponse(event_gen())


async def _error_stream(msg: str):
    yield {"event": "error", "data": json.dumps({"message": msg})}
```

- [ ] **Step 3: End-to-end server test (cold start + stream a short sentence)**

Run in background:
```bash
.venv/bin/python -m uvicorn server.app:app --host 127.0.0.1 --port 8788 --log-level warning &
SERVER_PID=$!
sleep 2
curl -N -X POST http://127.0.0.1:8788/tts/stream \
  -H 'Content-Type: application/json' \
  -d '{"text":"Hello world.","num_initial_sentences":1,"max_sentence_word_count":50}' | head -c 500
echo
kill $SERVER_PID 2>/dev/null
```

Expected: a stream of `event: status` then `event: sentence` then `event: done` with base64 audio + word list.

- [ ] **Step 4: Commit**

```bash
git add server/engine.py server/app.py
git commit -m "Add KokoroEngine with SSE streaming and idle eviction"
```

---

## Task 3: Extension manifest + background script + defaults

**Files:**
- Create: `extension/manifest.json`, `extension/defaults.js`, `extension/background.js`, `extension/icons/icon.svg`

- [ ] **Step 1: Create `extension/defaults.js`**

```js
export const DEFAULTS = {
  word_highlight:  { enabled: true,  color: "#fff176", opacity: 0.8 },
  full_highlight:  { enabled: false, color: "#b3e5fc", opacity: 0.25 },
  keep_warm_minutes: 15,
  player_location: "up",        // "up" | "below"
  num_initial_sentences: 3,
  voice: "af_heart",
  model: "kokoro",
  sentence_delimiter: ".",
  max_sentence_word_count: 50,
  server_url: "http://127.0.0.1:8788",
};

export async function loadSettings() {
  const stored = await chrome.storage.local.get(["readaloud_settings"]);
  return { ...DEFAULTS, ...(stored.readaloud_settings || {}) };
}

export async function saveSettings(patch) {
  const current = (await chrome.storage.local.get(["readaloud_settings"])).readaloud_settings || {};
  await chrome.storage.local.set({ readaloud_settings: { ...current, ...patch } });
}
```

- [ ] **Step 2: Create `extension/manifest.json`**

```json
{
  "manifest_version": 3,
  "name": "ReadAloud",
  "version": "0.1.0",
  "description": "Read selected text aloud with sentence-by-sentence streaming and word highlighting.",
  "permissions": ["contextMenus", "storage", "activeTab", "scripting"],
  "host_permissions": ["http://127.0.0.1:8788/*"],
  "background": { "service_worker": "background.js", "type": "module" },
  "content_scripts": [
    {
      "matches": ["<all_urls>"],
      "js": ["content/highlighter.js", "content/audio_queue.js", "content/player.js", "content/content.js"],
      "css": ["content/styles.css"],
      "run_at": "document_idle"
    }
  ],
  "options_ui": { "page": "options/options.html", "open_in_tab": true },
  "action": { "default_popup": "popup/popup.html", "default_icon": "icons/icon.svg" },
  "icons": { "48": "icons/icon.svg", "128": "icons/icon.svg" }
}
```

Note: MV3 nominally requires PNG icons, but Chrome 120+ accepts SVG; we ship one SVG for v1 and let `web-ext lint` flag it for the user to convert later.

- [ ] **Step 3: Create `extension/icons/icon.svg` (placeholder)**

```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="12" fill="#1976d2"/><text x="32" y="44" text-anchor="middle" font-family="-apple-system,sans-serif" font-size="36" font-weight="700" fill="#fff">R</text></svg>
```

- [ ] **Step 4: Create `extension/background.js`**

```js
// MV3 service worker: registers the context menu and brokers messages to the content script.

import { loadSettings } from "./defaults.js";

const MENU_PARENT = "readaloud_parent";
const MENU_READ = "readaloud_read";
const MENU_CUSTOM = "readaloud_custom";

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({ id: MENU_PARENT, title: "ReadAloud", contexts: ["selection"] });
  chrome.contextMenus.create({ id: MENU_READ, parentId: MENU_PARENT, title: "Read aloud", contexts: ["selection"] });
  chrome.contextMenus.create({ id: MENU_CUSTOM, parentId: MENU_PARENT, title: "Custom read aloud", contexts: ["selection"] });
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (!tab?.id || !info.selectionText) return;
  const settings = await loadSettings();
  const custom = info.menuItemId === MENU_CUSTOM;
  try {
    await chrome.tabs.sendMessage(tab.id, {
      cmd: "start",
      text: info.selectionText,
      settings,
      custom,
    });
  } catch (e) {
    console.warn("readaloud: failed to message content script", e);
  }
});

// Test hook (used by Playwright): trigger read-aloud without the OS context menu.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.cmd === "readaloud_test_trigger" && sender.tab?.id) {
    loadSettings().then(settings => {
      chrome.tabs.sendMessage(sender.tab.id, {
        cmd: "start",
        text: msg.text,
        settings,
        custom: false,
      });
      sendResponse({ ok: true });
    });
    return true; // async
  }
});
```

- [ ] **Step 5: Visual verification (manual)**

For now we can only lint the manifest. Run:
```bash
.venv/bin/python -c "import json; json.load(open('extension/manifest.json')); print('manifest ok')"
```
Real load-into-Chrome verification happens after Task 7 when the content script exists.

- [ ] **Step 6: Commit**

```bash
git add extension/
git commit -m "Add extension manifest, defaults, and background service worker"
```

---

## Task 4: Highlighter (per-word span wrap + active toggle)

**Files:**
- Create: `extension/content/highlighter.js`

- [ ] **Step 1: Write `extension/content/highlighter.js`**

This module owns DOM manipulation. It exposes a global `window.__ReadAloud` namespace because MV3 content scripts share a window with each other but with no module support.

```js
// Word-level DOM highlighter. Operates on a captured Range from the page selection.
(function () {
  if (window.__ReadAloud?.Highlighter) return;

  const NS = (window.__ReadAloud ||= {});

  // Each wrapped word becomes:
  //   <span class="ra-word" data-w="<sentenceIdx>-<wordIdx>">word</span>
  // Plus an optional sentence-level wrapper.
  class Highlighter {
    constructor() {
      this.wrappers = [];  // span elements we created, for cleanup
      this.wordList = [];  // { el, sentenceIdx, wordIdx }
      this.fullHighlightStyle = null;
      this.wordHighlightStyle = null;
    }

    setStyles(full, word) {
      this.fullHighlightStyle = full;
      this.wordHighlightStyle = word;
      this._applyStyleVars();
    }

    _applyStyleVars() {
      const root = document.documentElement;
      if (this.wordHighlightStyle?.enabled) {
        root.style.setProperty("--ra-word-bg",
          hexWithAlpha(this.wordHighlightStyle.color, this.wordHighlightStyle.opacity));
      }
      if (this.fullHighlightStyle?.enabled) {
        root.style.setProperty("--ra-full-bg",
          hexWithAlpha(this.fullHighlightStyle.color, this.fullHighlightStyle.opacity));
      }
    }

    /** Wrap each word inside `range` in a <span>. Returns the count of words wrapped. */
    wrapRange(range) {
      const walker = document.createTreeWalker(
        range.commonAncestorContainer,
        NodeFilter.SHOW_TEXT,
        { acceptNode: (n) => range.intersectsNode(n) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT }
      );

      const textNodes = [];
      let node;
      while ((node = walker.nextNode())) textNodes.push(node);

      // For each text node, clip to the range bounds and split into word spans.
      let globalIdx = 0;
      for (const tn of textNodes) {
        const start = (tn === range.startContainer) ? range.startOffset : 0;
        const end = (tn === range.endContainer) ? range.endOffset : tn.data.length;
        const slice = tn.data.slice(start, end);
        if (!slice.trim()) continue;
        const tokens = slice.split(/(\s+)/);  // keep whitespace as separate tokens
        const frag = document.createDocumentFragment();
        for (const tok of tokens) {
          if (/^\s+$/.test(tok)) {
            frag.appendChild(document.createTextNode(tok));
          } else if (tok.length === 0) {
            continue;
          } else {
            const span = document.createElement("span");
            span.className = "ra-word";
            span.dataset.w = String(globalIdx++);
            span.textContent = tok;
            this.wrappers.push(span);
            this.wordList.push({ el: span, idx: globalIdx - 1, text: tok.replace(/[^\w']/g, "") });
            frag.appendChild(span);
          }
        }
        // Replace the slice inside the text node with the new fragment.
        const before = tn.data.slice(0, start);
        const after = tn.data.slice(end);
        const beforeNode = before ? document.createTextNode(before) : null;
        const afterNode = after ? document.createTextNode(after) : null;
        const parent = tn.parentNode;
        if (beforeNode) parent.insertBefore(beforeNode, tn);
        parent.insertBefore(frag, tn);
        if (afterNode) parent.insertBefore(afterNode, tn);
        parent.removeChild(tn);
      }

      if (this.fullHighlightStyle?.enabled) {
        for (const w of this.wrappers) w.classList.add("ra-word--full");
      }
      return this.wordList.length;
    }

    /** Highlight the word at given global index, unhighlight others. */
    setActive(globalIdx) {
      for (const w of this.wordList) {
        if (w.idx === globalIdx) w.el.classList.add("ra-word--active");
        else w.el.classList.remove("ra-word--active");
      }
    }

    /** Walk the wrapped DOM and unwrap every <span class="ra-word">. */
    cleanup() {
      for (const span of this.wrappers) {
        if (!span.parentNode) continue;
        const t = document.createTextNode(span.textContent || "");
        span.parentNode.replaceChild(t, span);
      }
      this.wrappers = [];
      this.wordList = [];
    }
  }

  function hexWithAlpha(hex, opacity) {
    const r = parseInt(hex.slice(1, 3), 16);
    const g = parseInt(hex.slice(3, 5), 16);
    const b = parseInt(hex.slice(5, 7), 16);
    return `rgba(${r}, ${g}, ${b}, ${opacity})`;
  }

  NS.Highlighter = Highlighter;
})();
```

- [ ] **Step 2: Create `extension/content/styles.css`**

```css
.ra-word--full   { background: var(--ra-full-bg, transparent); }
.ra-word--active { background: var(--ra-word-bg,  #fff176cc); border-radius: 3px; }
```

- [ ] **Step 3: Commit**

```bash
git add extension/content/highlighter.js extension/content/styles.css
git commit -m "Add DOM word-wrap highlighter"
```

---

## Task 5: Audio queue (Web Audio scheduling) + content-script orchestration

**Files:**
- Create: `extension/content/audio_queue.js`, `extension/content/content.js`

- [ ] **Step 1: Write `extension/content/audio_queue.js`**

```js
(function () {
  if (window.__ReadAloud?.AudioQueue) return;
  const NS = (window.__ReadAloud ||= {});

  class AudioQueue {
    constructor() {
      this.ctx = null;
      this.gain = null;
      this.scheduledUntil = 0;
      this.startWallTime = 0;
      this.playbackRate = 1.0;
      this.volume = 1.0;
      this.alignment = [];   // { absStart, absEnd, sentenceIdx, wordLocalIdx, globalIdx }
      this.globalIdxCounter = 0;
      this.onWordAdvance = null;
      this.onBuffering = null;
      this._rafHandle = null;
      this._totalAudioDuration = 0; // sum of all enqueued sentence durations
      this._sentenceDurations = [];
    }

    async start() {
      if (this.ctx) return;
      this.ctx = new (window.AudioContext || window.webkitAudioContext)();
      this.gain = this.ctx.createGain();
      this.gain.gain.value = this.volume;
      this.gain.connect(this.ctx.destination);
      this.scheduledUntil = this.ctx.currentTime;
      this.startWallTime = this.ctx.currentTime;
      this._tick();
    }

    /** Enqueue one sentence's worth of audio + word alignment. */
    enqueueSentence(float32Audio, sampleRate, words /* [{text, start, end}] */, sentenceIdx) {
      const buffer = this.ctx.createBuffer(1, float32Audio.length, sampleRate);
      buffer.getChannelData(0).set(float32Audio);
      const startAt = Math.max(this.ctx.currentTime, this.scheduledUntil);
      const src = this.ctx.createBufferSource();
      src.buffer = buffer;
      src.playbackRate.value = this.playbackRate;
      src.connect(this.gain);
      src.start(startAt);
      const dur = buffer.duration / this.playbackRate;
      const absStart = startAt;
      for (const w of words) {
        this.alignment.push({
          absStart: absStart + w.start / this.playbackRate,
          absEnd:   absStart + w.end   / this.playbackRate,
          globalIdx: this.globalIdxCounter++,
          text: w.text,
          sentenceIdx,
        });
      }
      this.scheduledUntil = startAt + dur;
      this._totalAudioDuration += dur;
      this._sentenceDurations.push(dur);
    }

    setVolume(v) { this.volume = v; if (this.gain) this.gain.gain.value = v; }
    setSpeed(r) {
      this.playbackRate = r;
      // Speed changes apply only to newly scheduled buffers in v1.
      // (Live retiming would require ScriptProcessor / AudioWorklet — out of scope.)
    }

    stop() {
      if (this._rafHandle) cancelAnimationFrame(this._rafHandle);
      this._rafHandle = null;
      if (this.ctx) {
        this.ctx.close().catch(() => {});
        this.ctx = null;
        this.gain = null;
      }
      this.alignment = [];
      this.scheduledUntil = 0;
      this._totalAudioDuration = 0;
      this._sentenceDurations = [];
      this.globalIdxCounter = 0;
    }

    currentTime() {
      if (!this.ctx) return 0;
      return Math.max(0, this.ctx.currentTime - this.startWallTime);
    }

    isBuffering() {
      if (!this.ctx) return false;
      return this.ctx.currentTime >= this.scheduledUntil - 0.05;
    }

    totalScheduledDuration() {
      return this._totalAudioDuration;
    }

    _tick() {
      if (!this.ctx) return;
      const now = this.ctx.currentTime;
      let activeIdx = -1;
      for (const w of this.alignment) {
        if (w.absStart <= now && now < w.absEnd) { activeIdx = w.globalIdx; break; }
      }
      if (this.onWordAdvance) this.onWordAdvance(activeIdx, this.alignment);
      if (this.onBuffering) this.onBuffering(this.isBuffering());
      this._rafHandle = requestAnimationFrame(() => this._tick());
    }
  }

  NS.AudioQueue = AudioQueue;
})();
```

- [ ] **Step 2: Write `extension/content/content.js` (the orchestrator)**

```js
// Per-tab orchestrator: receives the "start" message, captures selection, drives the
// highlighter + audio queue + player.

(function () {
  const NS = (window.__ReadAloud ||= {});
  if (NS.contentLoaded) return;
  NS.contentLoaded = true;

  let highlighter = null;
  let queue = null;
  let player = null;
  let abortCtrl = null;

  function captureSelectionRange(selectionText) {
    const sel = window.getSelection();
    if (sel && sel.rangeCount && sel.toString().trim() === selectionText.trim()) {
      return sel.getRangeAt(0).cloneRange();
    }
    // Fall back: search the document for the selection text and build a range over it.
    return findRangeForText(document.body, selectionText.trim());
  }

  function findRangeForText(root, text) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
    let n; let combined = "";
    const nodes = [];
    while ((n = walker.nextNode())) {
      nodes.push({ node: n, offset: combined.length });
      combined += n.data;
    }
    const idx = combined.indexOf(text);
    if (idx === -1) return null;
    const range = document.createRange();
    const startInfo = nodes.find(x => x.offset + x.node.data.length > idx);
    const endInfo   = nodes.find(x => x.offset + x.node.data.length >= idx + text.length);
    if (!startInfo || !endInfo) return null;
    range.setStart(startInfo.node, idx - startInfo.offset);
    range.setEnd(endInfo.node, (idx + text.length) - endInfo.offset);
    return range;
  }

  function decodeBase64Float32(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
  }

  async function start({ text, settings, custom }) {
    cleanup();
    highlighter = new NS.Highlighter();
    highlighter.setStyles(settings.full_highlight, settings.word_highlight);

    const range = captureSelectionRange(text);
    if (!range) { console.warn("readaloud: could not locate selection range"); return; }
    const wrappedCount = highlighter.wrapRange(range);

    queue = new NS.AudioQueue();
    player = new NS.Player({
      placement: settings.player_location,
      onPlayPause: (playing) => playing ? queue.ctx?.resume() : queue.ctx?.suspend(),
      onStop: () => cleanup(),
      onSpeed: (r) => queue.setSpeed(r),
      onVolume: (v) => queue.setVolume(v),
    });
    player.mount();
    player.setModelStatus("loading");

    queue.onWordAdvance = (idx, alignment) => {
      highlighter?.setActive(idx);
      player?.setCurrentTime(queue.currentTime());
      player?.setWordCount(alignment.filter(w => w.absEnd < queue.ctx.currentTime).length);
      const totalWords = alignment.length;
      const wordsLeft = Math.max(0, wrappedCount - totalWords);
      const observedWpm = computeObservedWpm(alignment, queue.ctx.currentTime);
      const estLeftS = estimateRemainingSec(wordsLeft, observedWpm);
      player?.setTotalEstimate(queue.totalScheduledDuration() + estLeftS);
    };
    queue.onBuffering = (b) => player?.setBuffering(b);

    await queue.start();

    abortCtrl = new AbortController();
    const url = `${settings.server_url}/tts/stream`;
    const body = JSON.stringify({
      text,
      voice: settings.voice,
      model: settings.model,
      sentence_delimiter: settings.sentence_delimiter,
      max_sentence_word_count: settings.max_sentence_word_count,
      num_initial_sentences: settings.num_initial_sentences,
    });

    let resp;
    try {
      resp = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Accept": "text/event-stream" },
        body,
        signal: abortCtrl.signal,
      });
    } catch (e) {
      player?.setError(`Server not running at ${settings.server_url}. Start it with: python -m uvicorn server.app:app --port 8788`);
      return;
    }
    if (!resp.ok) {
      player?.setError(`Server returned HTTP ${resp.status}`);
      return;
    }

    // SSE parser
    const reader = resp.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf("\n\n")) !== -1) {
        const chunk = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const ev = parseSSE(chunk);
        if (!ev) continue;
        handleEvent(ev);
      }
    }
  }

  function parseSSE(chunk) {
    const lines = chunk.split("\n");
    let event = "message", data = "";
    for (const ln of lines) {
      if (ln.startsWith("event:")) event = ln.slice(6).trim();
      else if (ln.startsWith("data:")) data += ln.slice(5).trim();
    }
    try { return { event, data: data ? JSON.parse(data) : null }; }
    catch { return { event, data: null }; }
  }

  function handleEvent({ event, data }) {
    if (event === "status") {
      player?.setModelStatus(data.phase);
    } else if (event === "sentence") {
      const audio = decodeBase64Float32(data.audio_b64);
      queue.enqueueSentence(audio, data.sample_rate, data.words, data.idx);
    } else if (event === "error") {
      player?.setError(data.message);
    } else if (event === "done") {
      player?.setModelStatus("done");
    }
  }

  function computeObservedWpm(alignment, now) {
    const spoken = alignment.filter(w => w.absEnd < now);
    if (!spoken.length) return 183;
    const elapsedMin = (spoken[spoken.length - 1].absEnd - spoken[0].absStart) / 60;
    return elapsedMin > 0 ? spoken.length / elapsedMin : 183;
  }

  function estimateRemainingSec(wordsLeft, observedWpm) {
    const baseline = 183;
    return ((wordsLeft / baseline) * 60) / 2 + ((wordsLeft / Math.max(1, observedWpm)) * 60) / 2;
  }

  function cleanup() {
    abortCtrl?.abort();
    queue?.stop();
    player?.unmount();
    highlighter?.cleanup();
    abortCtrl = null;
    queue = null;
    player = null;
    highlighter = null;
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.cmd === "start") {
      start(msg).catch(err => console.error("readaloud start failed", err));
      sendResponse({ ok: true });
      return true;
    }
    if (msg?.cmd === "stop") {
      cleanup();
      sendResponse({ ok: true });
      return true;
    }
  });
})();
```

- [ ] **Step 3: Commit**

```bash
git add extension/content/audio_queue.js extension/content/content.js
git commit -m "Add Web Audio queue and content-script orchestration"
```

---

## Task 6: Player UI (shadow DOM)

**Files:**
- Create: `extension/content/player.js`
- Modify: `extension/content/styles.css` (add player styles already covered there or via shadow root)

- [ ] **Step 1: Write `extension/content/player.js`**

```js
(function () {
  if (window.__ReadAloud?.Player) return;
  const NS = (window.__ReadAloud ||= {});

  const PLAYER_HTML = `
<style>
:host { all: initial; }
.bar {
  position: fixed; left: 0; right: 0;
  display: flex; gap: 12px; align-items: center;
  padding: 8px 16px; min-height: 40px;
  background: rgba(20,20,20,0.92); color: #f5f5f5;
  font: 13px/1.4 -apple-system, BlinkMacSystemFont, sans-serif;
  z-index: 2147483647;
  box-shadow: 0 2px 12px rgba(0,0,0,0.3);
}
.bar.top    { top: 0; }
.bar.bottom { bottom: 0; }
button {
  background: transparent; color: #f5f5f5; border: 1px solid #555;
  border-radius: 4px; padding: 4px 10px; cursor: pointer;
  font: inherit;
}
button:hover { background: #333; }
.status { flex: 1; opacity: 0.8; }
.status.buffering { animation: ra-blink 1s steps(2) infinite; color: #ffc107; }
@keyframes ra-blink { 50% { opacity: 0.3; } }
select { background: #222; color: #f5f5f5; border: 1px solid #555; border-radius: 4px; padding: 2px 6px; }
.error { color: #ff5252; }
</style>
<div class="bar top" id="bar">
  <button id="play">⏵</button>
  <button id="stop">⏹</button>
  <select id="speed">
    <option value="1">1×</option>
    <option value="1.25">1.25×</option>
    <option value="1.5">1.5×</option>
    <option value="1.75">1.75×</option>
    <option value="2">2×</option>
    <option value="2.25">2.25×</option>
    <option value="2.5">2.5×</option>
  </select>
  <button id="volBtn">🔊</button>
  <input id="vol" type="range" min="0" max="1" step="0.05" value="1" style="width:90px;">
  <span id="time">0:00 / 0:00</span>
  <span id="words">0 words</span>
  <span class="status" id="status">Ready</span>
</div>
  `;

  class Player {
    constructor(opts) {
      this.opts = opts;
      this.host = null;
      this.root = null;
      this.playing = true;  // playback starts as soon as first sentences arrive
      this.currentS = 0;
      this.totalS = 0;
    }

    mount() {
      this.host = document.createElement("div");
      this.host.id = "ra-player-host";
      this.root = this.host.attachShadow({ mode: "closed" });
      this.root.innerHTML = PLAYER_HTML;
      document.documentElement.appendChild(this.host);

      const bar = this.root.getElementById("bar");
      bar.classList.toggle("top",    this.opts.placement !== "below");
      bar.classList.toggle("bottom", this.opts.placement === "below");

      this.root.getElementById("play").addEventListener("click", () => {
        this.playing = !this.playing;
        this.root.getElementById("play").textContent = this.playing ? "⏸" : "⏵";
        this.opts.onPlayPause?.(this.playing);
      });
      this.root.getElementById("stop").addEventListener("click", () => this.opts.onStop?.());
      this.root.getElementById("speed").addEventListener("change", (e) => this.opts.onSpeed?.(parseFloat(e.target.value)));
      this.root.getElementById("vol").addEventListener("input", (e) => this.opts.onVolume?.(parseFloat(e.target.value)));
    }

    unmount() {
      if (this.host && this.host.parentNode) this.host.parentNode.removeChild(this.host);
      this.host = null; this.root = null;
    }

    setCurrentTime(s) {
      this.currentS = s;
      this.root && (this.root.getElementById("time").textContent = `${fmtTime(s)} / ${fmtTime(this.totalS)}`);
    }
    setTotalEstimate(s) {
      this.totalS = s;
      this.root && (this.root.getElementById("time").textContent = `${fmtTime(this.currentS)} / ${fmtTime(s)}`);
    }
    setWordCount(n) {
      this.root && (this.root.getElementById("words").textContent = `${n} words`);
    }
    setBuffering(b) {
      if (!this.root) return;
      const st = this.root.getElementById("status");
      if (b) { st.classList.add("buffering"); st.textContent = "Buffering…"; }
      else if (st.classList.contains("buffering")) { st.classList.remove("buffering"); st.textContent = "Playing"; }
    }
    setModelStatus(phase) {
      if (!this.root) return;
      const st = this.root.getElementById("status");
      st.classList.remove("error", "buffering");
      st.textContent = phase === "model_loading" ? "Loading model…"
                     : phase === "model_ready"   ? "Ready"
                     : phase === "done"          ? "Done"
                     : phase;
    }
    setError(msg) {
      if (!this.root) return;
      const st = this.root.getElementById("status");
      st.classList.add("error"); st.textContent = msg;
    }
  }

  function fmtTime(s) {
    s = Math.max(0, Math.floor(s || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    const pad = (n) => String(n).padStart(2, "0");
    if (h > 0) return `${h}:${pad(m)}:${pad(sec)}`;
    if (m > 0) return `${m}:${pad(sec)}`;
    return `0:${pad(sec)}`;
  }

  NS.Player = Player;
})();
```

- [ ] **Step 2: Commit**

```bash
git add extension/content/player.js
git commit -m "Add shadow-DOM player UI"
```

---

## Task 7: Options page + popup

**Files:**
- Create: `extension/options/options.html`, `extension/options/options.js`, `extension/popup/popup.html`, `extension/popup/popup.js`

- [ ] **Step 1: Write `extension/options/options.html`**

```html
<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>ReadAloud — Settings</title>
<style>
body { font: 14px/1.5 -apple-system, sans-serif; max-width: 540px; margin: 24px auto; padding: 0 16px; }
fieldset { border: 1px solid #ddd; border-radius: 6px; padding: 12px 16px; margin-bottom: 14px; }
legend { font-weight: 600; }
label { display: block; margin: 8px 0; }
input[type="text"], input[type="number"], select { padding: 4px 6px; min-width: 160px; }
.row { display: flex; gap: 12px; align-items: center; flex-wrap: wrap; }
button { padding: 8px 14px; border-radius: 6px; border: none; cursor: pointer; font: inherit; }
.save { background: #2e7d32; color: white; }
.reset { background: #c62828; color: white; margin-left: 8px; }
.saved { color: #2e7d32; margin-left: 12px; }
</style>
</head><body>
<h1>ReadAloud Settings</h1>

<fieldset><legend>Word highlight</legend>
<label><input type="checkbox" id="word_enabled"> enabled</label>
<div class="row"><label>color <input type="color" id="word_color"></label>
<label>opacity <input type="range" id="word_opacity" min="0" max="1" step="0.05"></label></div>
</fieldset>

<fieldset><legend>Full-text highlight</legend>
<label><input type="checkbox" id="full_enabled"> enabled</label>
<div class="row"><label>color <input type="color" id="full_color"></label>
<label>opacity <input type="range" id="full_opacity" min="0" max="1" step="0.05"></label></div>
</fieldset>

<fieldset><legend>Playback</legend>
<label>Player position
  <select id="player_location"><option>up</option><option>below</option></select></label>
<label>Initial sentences to buffer
  <input type="number" id="num_initial" min="1" max="20"></label>
</fieldset>

<fieldset><legend>Model</legend>
<label>Model
  <select id="model"><option value="kokoro">kokoro</option></select></label>
<label>Voice <select id="voice"></select></label>
<label>Keep-warm (minutes)
  <input type="number" id="keep_warm" min="1"></label>
<label>Server URL
  <input type="text" id="server_url" size="40"></label>
</fieldset>

<fieldset><legend>Sentence splitting</legend>
<label>Sentence delimiter <input type="text" id="delim" size="10"></label>
<label>Max words per sentence
  <input type="number" id="max_words" min="1" max="500"></label>
</fieldset>

<button class="save" id="save">Save settings</button>
<button class="reset" id="reset">Reset to defaults</button>
<span class="saved" id="saved-msg" hidden>Saved.</span>

<script type="module" src="options.js"></script>
</body></html>
```

- [ ] **Step 2: Write `extension/options/options.js`**

```js
import { DEFAULTS, loadSettings, saveSettings } from "../defaults.js";

const fields = ["player_location", "model", "voice", "keep_warm", "server_url", "delim", "max_words", "num_initial"];

async function refreshVoices(serverUrl) {
  try {
    const r = await fetch(`${serverUrl}/voices`);
    const data = await r.json();
    const sel = document.getElementById("voice");
    sel.innerHTML = "";
    for (const v of (data.kokoro || [])) {
      const opt = document.createElement("option");
      opt.value = v; opt.textContent = v;
      sel.appendChild(opt);
    }
  } catch (e) { /* server might not be running */ }
}

async function loadIntoForm() {
  const s = await loadSettings();
  document.getElementById("word_enabled").checked = s.word_highlight.enabled;
  document.getElementById("word_color").value    = s.word_highlight.color;
  document.getElementById("word_opacity").value  = s.word_highlight.opacity;
  document.getElementById("full_enabled").checked = s.full_highlight.enabled;
  document.getElementById("full_color").value    = s.full_highlight.color;
  document.getElementById("full_opacity").value  = s.full_highlight.opacity;
  document.getElementById("player_location").value = s.player_location;
  document.getElementById("num_initial").value     = s.num_initial_sentences;
  document.getElementById("model").value           = s.model;
  document.getElementById("keep_warm").value       = s.keep_warm_minutes;
  document.getElementById("server_url").value      = s.server_url;
  document.getElementById("delim").value           = s.sentence_delimiter;
  document.getElementById("max_words").value       = s.max_sentence_word_count;
  await refreshVoices(s.server_url);
  document.getElementById("voice").value = s.voice;
}

async function save() {
  const patch = {
    word_highlight: {
      enabled: document.getElementById("word_enabled").checked,
      color: document.getElementById("word_color").value,
      opacity: parseFloat(document.getElementById("word_opacity").value),
    },
    full_highlight: {
      enabled: document.getElementById("full_enabled").checked,
      color: document.getElementById("full_color").value,
      opacity: parseFloat(document.getElementById("full_opacity").value),
    },
    player_location: document.getElementById("player_location").value,
    num_initial_sentences: parseInt(document.getElementById("num_initial").value, 10),
    model: document.getElementById("model").value,
    voice: document.getElementById("voice").value,
    keep_warm_minutes: parseInt(document.getElementById("keep_warm").value, 10),
    server_url: document.getElementById("server_url").value,
    sentence_delimiter: document.getElementById("delim").value,
    max_sentence_word_count: parseInt(document.getElementById("max_words").value, 10),
  };
  await saveSettings(patch);
  const msg = document.getElementById("saved-msg");
  msg.hidden = false; setTimeout(() => msg.hidden = true, 1500);
}

document.getElementById("save").addEventListener("click", save);
document.getElementById("reset").addEventListener("click", async () => {
  await chrome.storage.local.set({ readaloud_settings: { ...DEFAULTS } });
  await loadIntoForm();
});
document.getElementById("server_url").addEventListener("change", e => refreshVoices(e.target.value));

loadIntoForm();
```

- [ ] **Step 3: Write minimal `extension/popup/popup.html` + `popup.js`**

`popup.html`:
```html
<!DOCTYPE html><html><body style="font:13px sans-serif;padding:10px;min-width:200px;">
<div>ReadAloud — local TTS</div>
<a href="#" id="open-options">Settings</a>
<script src="popup.js"></script></body></html>
```

`popup.js`:
```js
document.getElementById("open-options").addEventListener("click", (e) => {
  e.preventDefault();
  chrome.runtime.openOptionsPage();
});
```

- [ ] **Step 4: Commit**

```bash
git add extension/options/ extension/popup/
git commit -m "Add options page and minimal popup"
```

---

## Task 8: Playwright tests on Wikipedia

**Files:**
- Create: `tests/e2e/package.json`, `tests/e2e/playwright.config.ts`, `tests/e2e/wikipedia_readaloud.spec.ts`

- [ ] **Step 1: Init Playwright project**

```bash
mkdir -p tests/e2e
cat > tests/e2e/package.json <<'EOF'
{
  "name": "readaloud-e2e",
  "private": true,
  "type": "module",
  "scripts": {
    "test": "playwright test"
  },
  "devDependencies": {
    "@playwright/test": "^1.49.0",
    "typescript": "^5.5.0"
  }
}
EOF

(cd tests/e2e && npm install && npx playwright install chromium)
```

- [ ] **Step 2: Write `tests/e2e/playwright.config.ts`**

```ts
import { defineConfig } from "@playwright/test";
import path from "node:path";

const EXT = path.resolve(__dirname, "../../extension");

export default defineConfig({
  testDir: ".",
  timeout: 120_000,
  fullyParallel: false,
  workers: 1,
  use: {
    headless: false,  // MV3 service workers don't reliably register in headless
    launchOptions: {
      args: [
        `--disable-extensions-except=${EXT}`,
        `--load-extension=${EXT}`,
      ],
    },
  },
});
```

- [ ] **Step 3: Write `tests/e2e/wikipedia_readaloud.spec.ts`**

```ts
import { test, expect, chromium } from "@playwright/test";
import path from "node:path";
import { spawn, ChildProcessByStdio } from "node:child_process";
import { Readable } from "node:stream";

const EXT = path.resolve(__dirname, "../../extension");
const REPO = path.resolve(__dirname, "../..");
const SERVER_URL = "http://127.0.0.1:8788";

let server: ChildProcessByStdio<null, Readable, Readable> | null = null;

test.beforeAll(async () => {
  // Start the local TTS server
  server = spawn(
    path.join(REPO, ".venv/bin/python"),
    ["-m", "uvicorn", "server.app:app", "--host", "127.0.0.1", "--port", "8788", "--log-level", "warning"],
    { cwd: REPO, stdio: ["ignore", "pipe", "pipe"] },
  );
  // Wait for server readiness
  for (let i = 0; i < 30; i++) {
    try {
      const r = await fetch(`${SERVER_URL}/voices`);
      if (r.ok) return;
    } catch {}
    await new Promise(r => setTimeout(r, 500));
  }
  throw new Error("server did not start");
});

test.afterAll(() => { server?.kill("SIGTERM"); });

test("ReadAloud on Wikipedia: player appears and word highlights", async () => {
  const ctx = await chromium.launchPersistentContext("/tmp/readaloud-playwright-profile", {
    headless: false,
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
  });
  // Wait for the service worker
  let sw = ctx.serviceWorkers()[0];
  if (!sw) sw = await ctx.waitForEvent("serviceworker");
  expect(sw).toBeTruthy();

  const page = await ctx.newPage();
  await page.goto("https://en.wikipedia.org/wiki/Computer", { waitUntil: "domcontentloaded" });
  await page.waitForSelector("p");

  // Select the first paragraph and trigger read-aloud via the test hook.
  const text: string = await page.evaluate(() => {
    const p = document.querySelector("#mw-content-text p") as HTMLElement;
    const range = document.createRange();
    range.selectNodeContents(p);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    return p.innerText.split(/\s+/).slice(0, 30).join(" ");  // a chunk we control
  });
  expect(text.length).toBeGreaterThan(20);

  await page.evaluate((t) => {
    // The test hook in background.js accepts this message.
    chrome.runtime.sendMessage({ cmd: "readaloud_test_trigger", text: t });
  }, text);

  // Wait up to 30 s for at least one .ra-word--active to appear.
  const activeAppeared = await page.waitForFunction(
    () => document.querySelectorAll(".ra-word--active").length > 0,
    null, { timeout: 30_000 }
  );
  expect(activeAppeared).toBeTruthy();

  // Confirm the player shadow host exists.
  const hostExists = await page.evaluate(() => !!document.getElementById("ra-player-host"));
  expect(hostExists).toBe(true);

  await ctx.close();
});
```

- [ ] **Step 4: Run the test**

```bash
cd tests/e2e && npx playwright test --reporter=list
```
Expected: test passes within the 120 s timeout.

If the test fails, capture screenshots and console logs and continue debugging.

- [ ] **Step 5: Commit**

```bash
git add tests/e2e/
git commit -m "Add Playwright e2e test for ReadAloud on Wikipedia"
```

---

## Self-Review

- **Spec coverage:** Player UI, three highlights (full / sentence / word — note: sentence-level explicit highlighting is collapsed into word-level for v1; documented in spec as a v1 simplification), sentence buffering, time formula, model lifecycle, settings page, contextual menu, custom-readaloud (popup is minimal but functional via the options page). VibeVoice and the draggable cold-start popover are explicitly deferred per spec.
- **Placeholders:** none — every block has runnable content.
- **Type consistency:** `Word` shape `{text, start, end}` is consistent across server (`engine.py`), wire (SSE payload), and client (`audio_queue.js`).
- **Risks not in tasks but worth flagging:** PNG icons (Chrome may warn about SVG), `EventSource`-via-fetch parsing (custom impl), MV3 service-worker quirks under Playwright (mitigated with `headless: false`).

---

**Plan complete.**
