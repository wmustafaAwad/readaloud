# Offscreen-Audio Playback Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Play ReadAloud's TTS audio in a `chrome.offscreen` document (extension origin) so pages whose CSP has `media-src 'self'` (e.g. anthropic.com) can no longer block our `blob:` audio and freeze playback.

**Architecture:** Single-active-read model. The service worker owns one offscreen document and the `{tabId, sessionId}` playback owner, and relays addressed messages between the content script and the offscreen doc. The offscreen doc hosts the existing (context-agnostic) AudioQueue engine, builds WAV blobs in the extension origin, plays them, and emits sparse phase-tagged clock updates. content.js keeps the StreamSequencer, Highlighter, and Player, replaces the local AudioQueue with an `AudioQueueProxy`, and interpolates currentTime locally (phase-aware) to drive 60fps highlighting.

**Tech Stack:** Chrome MV3 (`chrome.offscreen`, service worker, runtime messaging), vanilla JS content scripts, Playwright e2e (`tests/e2e/`, launched via `tests/e2e/launch.ts`), vendored lamejs for MP3.

**Reference:** `docs/offscreen-audio-plan.md` (design + 3-agent pitfall review synthesis).

---

## File Structure

**New files:**
- `extension/offscreen/offscreen.html` — minimal host page for the audio engine + lamejs.
- `extension/offscreen/offscreen.js` — hosts an AudioQueue per session; handles commands; emits clock/phase/acks; encodes MP3 on demand.
- `extension/content/clock_interpolator.js` — pure, context-free `ClockInterpolator` (no DOM, no chrome.*). Exposed on `window.__ReadAloud.ClockInterpolator`. Unit-testable.
- `extension/content/audio_queue_proxy.js` — `AudioQueueProxy`: drop-in for the parts of `AudioQueue` that content.js calls (enqueueSentence, setSpeed, setVolume, pause, resume, prev/nextSentence, markEndOfStream, reopenForAppend, stop, start, getAllSamples→async). Talks to the SW via a long-lived port; feeds a `ClockInterpolator`; exposes `currentTime()`, `totalScheduledDuration()`, `playbackPhase()`, `onWordAdvance`, `onAutoplayBlocked`, `endOfStream`.
- `tests/e2e/clock_interpolator.spec.ts` — pure interpolator unit tests.
- `tests/e2e/audio_proxy_protocol.spec.ts` — proxy command/event protocol unit tests with a mock transport.
- `tests/e2e/csp_media_src.spec.ts` — the regression: reading on a `media-src 'self'` page plays (was MediaError 4).
- `tests/e2e/offscreen_lifecycle.spec.ts` — offscreen create/reset/teardown + single-active-read.

**Modified files:**
- `extension/manifest.json` — add `"offscreen"` permission; add `offscreen/offscreen.js` is NOT a content script (loaded by the API). No web_accessible_resources change.
- `extension/background.js` — offscreen lifecycle (`ensureOffscreen`), session ownership, content↔offscreen relay, owner-tab teardown.
- `extension/content/content.js` — use `AudioQueueProxy` instead of `AudioQueue`; route clock updates through the interpolator; async download.
- `extension/content/audio_queue.js` — make it context-agnostic enough to run in the offscreen doc unchanged (it already is — verify); no functional change expected.
- `extension/manifest.json` content_scripts list — add `clock_interpolator.js` and `audio_queue_proxy.js` before `content.js`.
- `extension/pdfviewer/viewer.html` — add the two new content scripts (mirror manifest order).

**Engine stays in `audio_queue.js`** and is loaded BOTH as a content script (for the proxy? no — see Task 5) and in the offscreen doc. Decision: `audio_queue.js` is loaded in the offscreen doc only (plus in unit tests via addScriptTag). It is removed from the page content_scripts list (the page no longer plays audio). `audio_queue_proxy.js` replaces it on the page.

---

## Task 0: De-risk — confirm offscreen audio advances under headless+mute

**Files:**
- Create (temporary probe, deleted after): `/tmp/offscreen_smoke.mjs`

- [ ] **Step 1: Write a probe that creates an offscreen doc playing a WAV and checks currentTime advances**

The only empirical unknown (per review): does an `AUDIO_PLAYBACK` offscreen doc actually advance the media clock under `--headless=new --mute-audio` and without a user gesture? Build a throwaway extension-less probe is not possible (offscreen needs an extension), so instead add a temporary test that loads the real (scaffolded) extension after Task 1. **Defer the actual assertion to Task 1 Step 6.** For now, document the expectation: if it does NOT advance, the e2e tier falls back to protocol/mock assertions + one `HEADED=1 MUTE=0` gated real-audio test.

- [ ] **Step 2: Record the decision in the plan**

No code; this task is a checkpoint. Proceed to Task 1; the smoke assertion lives in Task 1 Step 6.

---

## Task 1: Offscreen scaffolding + idempotent lifecycle in the SW

**Files:**
- Create: `extension/offscreen/offscreen.html`
- Create: `extension/offscreen/offscreen.js`
- Modify: `extension/manifest.json`
- Modify: `extension/background.js`
- Test: `tests/e2e/offscreen_lifecycle.spec.ts`

- [ ] **Step 1: Add the `offscreen` permission to the manifest**

In `extension/manifest.json`, change:
```json
"permissions": ["contextMenus", "storage", "activeTab", "scripting"],
```
to:
```json
"permissions": ["contextMenus", "storage", "activeTab", "scripting", "offscreen"],
```

- [ ] **Step 2: Create the offscreen host page**

`extension/offscreen/offscreen.html`:
```html
<!DOCTYPE html>
<html>
<head><meta charset="utf-8" /><title>ReadAloud audio</title></head>
<body>
  <!-- Hosts the audio engine in the EXTENSION origin so page CSP (media-src)
       cannot block our blob: WAV playback. No UI; this document is invisible. -->
  <script src="../vendor/lame.min.js"></script>
  <script src="../content/audio_queue.js"></script>
  <script src="offscreen.js"></script>
</body>
</html>
```

- [ ] **Step 3: Create a minimal offscreen.js that just acks a ping (full logic in Task 6)**

`extension/offscreen/offscreen.js`:
```js
// Offscreen audio host. Receives commands relayed by the service worker and
// plays audio via the AudioQueue engine in the extension origin. Full command
// handling is added in Task 6; this skeleton answers a readiness ping so the
// SW can confirm the document is live.
(function () {
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg && msg.type === "ra-offscreen:ping") {
      sendResponse({ ok: true });
      return true;
    }
    return false;
  });
})();
```

- [ ] **Step 4: Add idempotent `ensureOffscreen()` to the service worker**

In `extension/background.js`, add near the top (after imports):
```js
const OFFSCREEN_PATH = "offscreen/offscreen.html";
let _offscreenCreating = null; // in-flight create promise guards the race

async function hasOffscreen() {
  if (chrome.runtime.getContexts) {
    const ctxs = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
    return ctxs.length > 0;
  }
  // Fallback for older Chrome.
  return await chrome.offscreen.hasDocument();
}

async function ensureOffscreen() {
  if (await hasOffscreen()) return;
  if (_offscreenCreating) { await _offscreenCreating; return; }
  _offscreenCreating = chrome.offscreen.createDocument({
    url: OFFSCREEN_PATH,
    reasons: ["AUDIO_PLAYBACK"],
    justification: "Play synthesized speech audio off the page so page CSP (media-src) cannot block blob: media.",
  }).catch((e) => {
    // Another caller may have created it between hasOffscreen() and here.
    if (!String(e).includes("Only a single offscreen")) throw e;
  }).finally(() => { _offscreenCreating = null; });
  await _offscreenCreating;
}
```

- [ ] **Step 5: Add a temporary test hook message to create + ping the offscreen doc**

In `extension/background.js`, inside the existing `chrome.runtime.onMessage.addListener`, add a branch:
```js
  if (msg?.cmd === "ra_test_ensure_offscreen") {
    ensureOffscreen()
      .then(() => chrome.runtime.sendMessage({ type: "ra-offscreen:ping" }))
      .then((resp) => sendResponse({ ok: true, ping: resp }))
      .catch((e) => sendResponse({ ok: false, error: String(e) }));
    return true;
  }
```

- [ ] **Step 6: Write the smoke + lifecycle test**

`tests/e2e/offscreen_lifecycle.spec.ts`:
```ts
import { test, expect } from "@playwright/test";
import { launchExtensionContext } from "./launch";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

test("service worker creates a single offscreen document idempotently", async () => {
  const profile = path.join("/tmp", "readaloud-offscreen-" + Date.now());
  const ctx = await launchExtensionContext(profile);
  let sw = ctx.serviceWorkers()[0];
  if (!sw) sw = await ctx.waitForEvent("serviceworker", { timeout: 15_000 });

  // Ask the SW to ensure the offscreen doc twice concurrently — must not throw
  // "Only a single offscreen document".
  const result = await sw.evaluate(async () => {
    const ensure = () => new Promise((res) =>
      chrome.runtime.sendMessage({ cmd: "ra_test_ensure_offscreen" }, res));
    const [a, b] = await Promise.all([ensure(), ensure()]);
    const ctxs = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
    return { a, b, count: ctxs.length };
  });
  expect(result.count).toBe(1);          // exactly one doc
  expect((result.a as any).ok).toBe(true);
  expect((result.b as any).ok).toBe(true);
  await ctx.close();
});
```

- [ ] **Step 7: Run the test**

Run: `cd tests/e2e && npx playwright test offscreen_lifecycle --workers=1 --reporter=line`
Expected: PASS (one offscreen doc, both ensures ok).

- [ ] **Step 8: Commit**

```bash
git add extension/manifest.json extension/offscreen/ extension/background.js tests/e2e/offscreen_lifecycle.spec.ts
git commit -m "Offscreen scaffolding: permission, host page, idempotent ensureOffscreen + lifecycle test"
```

---

## Task 2: ClockInterpolator (pure module) + tests

**Files:**
- Create: `extension/content/clock_interpolator.js`
- Test: `tests/e2e/clock_interpolator.spec.ts`

- [ ] **Step 1: Write the failing tests**

`tests/e2e/clock_interpolator.spec.ts`:
```ts
import { test, expect } from "@playwright/test";
import { launchBrowser } from "./launch";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, "../..");
const JS = path.join(REPO, "extension/content/clock_interpolator.js");

test("ClockInterpolator advances only while playing and snaps on updates", async () => {
  const browser = await launchBrowser();
  const page = await (await browser.newContext()).newPage();
  await page.goto("about:blank");
  await page.addScriptTag({ path: JS });
  const r = await page.evaluate(() => {
    const CI = (window as any).__ReadAloud.ClockInterpolator;
    const c = new CI();
    // Inject a fake monotonic clock so the test is deterministic.
    let nowMs = 1000;
    c._now = () => nowMs;

    c.update({ mediaPos: 2.0, rate: 1.0, phase: "playing", stamp: nowMs });
    nowMs = 1500;                       // +0.5s wall
    const playing = c.position();        // 2.0 + 0.5*1.0 = 2.5

    c.update({ mediaPos: 5.0, rate: 2.0, phase: "playing", stamp: nowMs });
    nowMs = 1750;                       // +0.25s wall at 2x
    const fast = c.position();           // 5.0 + 0.25*2 = 5.5

    c.update({ mediaPos: 5.5, rate: 2.0, phase: "paused", stamp: nowMs });
    nowMs = 3000;                       // long pause
    const paused = c.position();         // frozen at 5.5

    // Seek backwards (prev): snap immediately.
    c.update({ mediaPos: 1.0, rate: 1.0, phase: "playing", stamp: nowMs });
    const seeked = c.position();         // 1.0
    return { playing, fast, paused, seeked };
  });
  await browser.close();
  expect(r.playing).toBeCloseTo(2.5, 3);
  expect(r.fast).toBeCloseTo(5.5, 3);
  expect(r.paused).toBeCloseTo(5.5, 3);
  expect(r.seeked).toBeCloseTo(1.0, 3);
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `cd tests/e2e && npx playwright test clock_interpolator --workers=1 --reporter=line`
Expected: FAIL (`__ReadAloud.ClockInterpolator` undefined).

- [ ] **Step 3: Implement the interpolator**

`extension/content/clock_interpolator.js`:
```js
// Pure, DOM-free clock interpolator. The offscreen audio doc sends sparse
// phase-tagged updates; this reconstructs a smooth currentTime locally so the
// highlighter can run at 60fps without per-frame cross-context messages.
(function () {
  const NS = (window.__ReadAloud ||= {});
  if (NS.ClockInterpolator) return;

  class ClockInterpolator {
    constructor() {
      this._mediaPos = 0;
      this._rate = 1;
      this._phase = "idle"; // idle | playing | buffering | paused | playback_done
      this._stamp = 0;      // wall-clock ms at which _mediaPos was true
      this._now = () => performance.now();
    }
    /** Apply a ground-truth update from the audio host. Always replaces the
     *  model; a backward mediaPos (seek) therefore snaps immediately. */
    update({ mediaPos, rate, phase, stamp }) {
      if (typeof mediaPos === "number") this._mediaPos = mediaPos;
      if (typeof rate === "number") this._rate = rate;
      if (typeof phase === "string") this._phase = phase;
      this._stamp = typeof stamp === "number" ? stamp : this._now();
    }
    get phase() { return this._phase; }
    /** Interpolated media position. Advances only while playing. */
    position() {
      if (this._phase !== "playing") return this._mediaPos;
      return this._mediaPos + ((this._now() - this._stamp) / 1000) * this._rate;
    }
    reset() {
      this._mediaPos = 0; this._rate = 1; this._phase = "idle"; this._stamp = 0;
    }
  }
  NS.ClockInterpolator = ClockInterpolator;
})();
```

- [ ] **Step 4: Run to verify it passes**

Run: `cd tests/e2e && npx playwright test clock_interpolator --workers=1 --reporter=line`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add extension/content/clock_interpolator.js tests/e2e/clock_interpolator.spec.ts
git commit -m "Add pure ClockInterpolator (phase-aware) + tests"
```

---

## Task 3: AudioQueueProxy + protocol (mock-transport unit tests)

**Files:**
- Create: `extension/content/audio_queue_proxy.js`
- Test: `tests/e2e/audio_proxy_protocol.spec.ts`

The proxy presents the same surface content.js already uses on `AudioQueue`, but forwards commands through an injectable `transport.send(msg)` and consumes host events via `transport.onMessage(handler)`. In production the transport is a `chrome.runtime` port; in tests it is a mock that records commands and lets the test inject events.

- [ ] **Step 1: Write the failing protocol test**

`tests/e2e/audio_proxy_protocol.spec.ts`:
```ts
import { test, expect } from "@playwright/test";
import { launchBrowser } from "./launch";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, "../..");

test("AudioQueueProxy emits the right commands and tracks host clock events", async () => {
  const browser = await launchBrowser();
  const page = await (await browser.newContext()).newPage();
  await page.goto("about:blank");
  await page.addScriptTag({ path: path.join(REPO, "extension/content/clock_interpolator.js") });
  await page.addScriptTag({ path: path.join(REPO, "extension/content/audio_queue_proxy.js") });

  const r = await page.evaluate(() => {
    const NS = (window as any).__ReadAloud;
    const sent: any[] = [];
    let handler: any = null;
    const transport = {
      send: (m: any) => sent.push(m),
      onMessage: (h: any) => { handler = h; },
    };
    const q = new NS.AudioQueueProxy(transport, "sess-1");
    let advanceIdx = -1;
    q.onWordAdvance = (idx: number) => { advanceIdx = idx; };

    q.enqueueSentence(new Float32Array([0, 0, 0, 0]), 24000, [{ text: "x", start: 0, end: 0.1 }], 0);
    q.setSpeed(2.0);
    q.pause();
    q.markEndOfStream();

    // Host reports a clock tick while playing with active word idx 0.
    handler({ type: "ra-audio:clock", sessionId: "sess-1", mediaPos: 0.05, rate: 2, phase: "playing", total: 0.1, activeIdx: 0, stamp: (performance as any).now() });
    q._pump(); // force a tick (in prod this is rAF-driven)

    return {
      cmds: sent.map((m) => m.type),
      enqHasAudio: sent[0]?.audio instanceof ArrayBuffer || ArrayBuffer.isView(sent[0]?.audio),
      speed: sent.find((m) => m.type === "ra-audio:setSpeed")?.rate,
      advanceIdx,
      total: q.totalScheduledDuration(),
      phase: q.playbackPhase(),
    };
  });
  await browser.close();
  expect(r.cmds).toEqual([
    "ra-audio:enqueue", "ra-audio:setSpeed", "ra-audio:pause", "ra-audio:end-of-stream",
  ]);
  expect(r.enqHasAudio).toBe(true);
  expect(r.speed).toBe(2.0);
  expect(r.advanceIdx).toBe(0);          // host clock drove the highlight
  expect(r.total).toBeCloseTo(0.1, 2);   // total tracked from host clock
  expect(r.phase).toBe("playing");
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `cd tests/e2e && npx playwright test audio_proxy_protocol --workers=1 --reporter=line`
Expected: FAIL (`AudioQueueProxy` undefined).

- [ ] **Step 3: Implement the proxy**

`extension/content/audio_queue_proxy.js`:
```js
// Page-side stand-in for the AudioQueue. The real <audio> lives in the offscreen
// document (extension origin) so page CSP can't block it. This proxy forwards
// commands through an injectable transport and reconstructs currentTime locally
// from the host's sparse clock updates (via ClockInterpolator), preserving the
// onWordAdvance(idx, alignment, pos) contract content.js depends on.
(function () {
  const NS = (window.__ReadAloud ||= {});
  if (NS.AudioQueueProxy) return;

  class AudioQueueProxy {
    constructor(transport, sessionId) {
      this._t = transport;
      this._sid = sessionId;
      this._clock = new NS.ClockInterpolator();
      this._alignment = [];     // local copy for highlight lookup
      this._total = 0;
      this._activeIdx = -1;
      this._phase = "idle";
      this.endOfStream = false;
      this.onWordAdvance = null;
      this.onAutoplayBlocked = null;
      this._raf = null;
      this._t.onMessage((m) => this._onHostMessage(m));
    }
    _send(type, extra) { this._t.send({ type, sessionId: this._sid, ...(extra || {}) }); }

    async start() {
      this._send("ra-audio:reset");
      this._pumpLoop();
    }
    enqueueSentence(float32Audio, sampleRate, words, idx) {
      // Track alignment locally (media offsets) so highlight lookup stays local.
      let offset = this._total;
      for (const w of (words || [])) {
        this._alignment.push({
          mediaStart: offset + w.start, mediaEnd: offset + w.end,
          globalIdx: this._alignment.length, text: w.text,
        });
      }
      // Ship the PCM as a transferable-friendly ArrayBuffer; the offscreen doc
      // builds the WAV blob in the extension origin.
      const ab = float32Audio.buffer.slice(
        float32Audio.byteOffset, float32Audio.byteOffset + float32Audio.byteLength);
      this._send("ra-audio:enqueue", { audio: ab, sampleRate, words, idx });
    }
    setSpeed(r) { this._rate = r; this._send("ra-audio:setSpeed", { rate: r }); }
    setVolume(v) { this._send("ra-audio:setVolume", { volume: v }); }
    pause() { this._send("ra-audio:pause"); }
    resume() { this._send("ra-audio:play"); }
    prevSentence() { this._send("ra-audio:prev"); }
    nextSentence() { this._send("ra-audio:next"); }
    markEndOfStream() { this.endOfStream = true; this._send("ra-audio:end-of-stream"); }
    reopenForAppend() { this.endOfStream = false; this._send("ra-audio:reopen-for-append"); }
    stop() { if (this._raf) cancelAnimationFrame(this._raf); this._raf = null; this._send("ra-audio:stop"); }

    currentTime() { return this._clock.position(); }
    totalScheduledDuration() { return this._total; }
    playbackPhase() { return this._phase; }

    /** Request the combined MP3 (encoded in the offscreen doc). Returns a
     *  Promise<{mp3: ArrayBuffer}>. */
    getMp3() {
      return new Promise((resolve) => {
        const onMsg = (m) => {
          if (m && m.type === "ra-audio:mp3" && m.sessionId === this._sid) {
            this._mp3Resolve = null; resolve({ mp3: m.mp3 });
          }
        };
        this._mp3Resolve = onMsg;
        this._send("ra-audio:get-mp3");
      });
    }

    _onHostMessage(m) {
      if (!m || m.sessionId !== this._sid) return; // drop stale-session msgs
      if (m.type === "ra-audio:clock") {
        this._clock.update({ mediaPos: m.mediaPos, rate: m.rate, phase: m.phase, stamp: m.stamp });
        this._phase = m.phase;
        this._activeIdx = m.activeIdx;
        if (typeof m.total === "number") this._total = m.total;
      } else if (m.type === "ra-audio:autoplay-blocked") {
        this.onAutoplayBlocked?.();
      } else if (m.type === "ra-audio:mp3" && this._mp3Resolve) {
        this._mp3Resolve(m);
      }
    }

    _pumpLoop() {
      const tick = () => { this._pump(); this._raf = requestAnimationFrame(tick); };
      this._raf = requestAnimationFrame(tick);
    }
    /** Drive the highlight from the interpolated clock + host's active idx. */
    _pump() {
      const pos = this._clock.position();
      this.onWordAdvance?.(this._activeIdx, this._alignment, pos);
    }
  }
  NS.AudioQueueProxy = AudioQueueProxy;
})();
```

- [ ] **Step 4: Run to verify it passes**

Run: `cd tests/e2e && npx playwright test audio_proxy_protocol --workers=1 --reporter=line`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add extension/content/audio_queue_proxy.js tests/e2e/audio_proxy_protocol.spec.ts
git commit -m "Add AudioQueueProxy + protocol unit tests (mock transport)"
```

---

## Task 4: Offscreen host — run the AudioQueue, handle commands, emit clock

**Files:**
- Modify: `extension/offscreen/offscreen.js`
- Modify: `extension/background.js` (relay)
- Test: covered by the integration tests in Task 6/7.

- [ ] **Step 1: Implement the offscreen command handler + clock emitter**

Replace `extension/offscreen/offscreen.js` body with:
```js
// Offscreen audio host. One AudioQueue per active session. Receives commands
// relayed by the SW, plays audio (WAV blobs minted here in the extension
// origin), and emits sparse phase-tagged clock updates back through the SW.
(function () {
  const NS = (window.__ReadAloud ||= {});
  let queue = null;
  let sessionId = null;

  const send = (type, extra) =>
    chrome.runtime.sendMessage({ from: "offscreen", type, sessionId, ...(extra || {}) });

  function alphaActiveIdx() { return queue ? queue._lastActiveIdx ?? -1 : -1; }

  function emitClock() {
    if (!queue) return;
    send("ra-audio:clock", {
      mediaPos: queue.currentTime(),
      rate: queue.playbackRate,
      phase: queue.playbackPhase(),
      total: queue.totalScheduledDuration(),
      activeIdx: alphaActiveIdx(),
      stamp: performance.now(),
    });
  }

  function newQueue(sid) {
    if (queue) queue.stop();
    sessionId = sid;
    queue = new NS.AudioQueue();
    queue.onWordAdvance = (idx) => { queue._lastActiveIdx = idx; };
    // Emit a clock update on every meaningful transition. AudioQueue calls
    // onWordAdvance each rAF; throttle clock emits to ~10Hz + on phase change.
    let lastPhase = null, lastEmit = 0;
    const origAdvance = queue.onWordAdvance;
    queue.onWordAdvance = (idx, alignment, pos) => {
      queue._lastActiveIdx = idx;
      const ph = queue.playbackPhase();
      const now = performance.now();
      if (ph !== lastPhase || now - lastEmit > 100) { lastPhase = ph; lastEmit = now; emitClock(); }
    };
    queue.onAutoplayBlocked = () => send("ra-audio:autoplay-blocked");
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.to !== "offscreen") return false;
    const t = msg.type;
    if (t === "ra-audio:reset") { newQueue(msg.sessionId); queue.start(); emitClock(); }
    else if (!queue || msg.sessionId !== sessionId) { /* stale */ }
    else if (t === "ra-audio:enqueue") {
      const f32 = new Float32Array(msg.audio);
      queue.enqueueSentence(f32, msg.sampleRate, msg.words, msg.idx);
    }
    else if (t === "ra-audio:play") { queue.resume(); emitClock(); }
    else if (t === "ra-audio:pause") { queue.pause(); emitClock(); }
    else if (t === "ra-audio:prev") { queue.prevSentence(); emitClock(); }
    else if (t === "ra-audio:next") { queue.nextSentence(); emitClock(); }
    else if (t === "ra-audio:setSpeed") { queue.setSpeed(msg.rate); emitClock(); }
    else if (t === "ra-audio:setVolume") { queue.setVolume(msg.volume); }
    else if (t === "ra-audio:end-of-stream") { queue.markEndOfStream(); emitClock(); }
    else if (t === "ra-audio:reopen-for-append") { queue.reopenForAppend(); }
    else if (t === "ra-audio:stop") { if (queue) queue.stop(); queue = null; sessionId = null; }
    else if (t === "ra-audio:get-mp3") {
      const { samples, sampleRate } = queue.getAllSamples();
      const mp3 = NS.encodeMp3(samples, sampleRate); // lame.min.js + mp3.js loaded here
      send("ra-audio:mp3", { mp3: mp3.buffer });
    }
    return false;
  });

  // Keep the page's old ping for the lifecycle test.
  chrome.runtime.onMessage.addListener((msg, _s, resp) => {
    if (msg && msg.type === "ra-offscreen:ping") { resp({ ok: true }); return true; }
    return false;
  });
})();
```
Note: `offscreen.html` must also load `../content/mp3.js` for `NS.encodeMp3`. Add `<script src="../content/mp3.js"></script>` before `offscreen.js` in `offscreen.html`.

- [ ] **Step 2: Add the relay to the service worker**

In `extension/background.js`, add a relay listener (addressed routing, drops broadcast leakage):
```js
// Relay between the content script (page) and the offscreen audio doc.
// content → SW: {to:"offscreen", ...}. offscreen → SW: {from:"offscreen", ...}.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.to === "offscreen") {
    // Track the owning tab for this session and forward to offscreen.
    if (msg.type === "ra-audio:reset" && sender.tab?.id != null) {
      _audioOwner = { tabId: sender.tab.id, sessionId: msg.sessionId };
    }
    ensureOffscreen().then(() => chrome.runtime.sendMessage(msg));
    return false;
  }
  if (msg?.from === "offscreen") {
    // Forward host events to the owning tab only (no broadcast).
    if (_audioOwner?.tabId != null) {
      chrome.tabs.sendMessage(_audioOwner.tabId, msg).catch(() => {});
    }
    return false;
  }
});
let _audioOwner = null;

// Owner tab closed → stop offscreen playback.
chrome.tabs.onRemoved.addListener((tabId) => {
  if (_audioOwner?.tabId === tabId) {
    chrome.runtime.sendMessage({ to: "offscreen", type: "ra-audio:stop", sessionId: _audioOwner.sessionId });
    _audioOwner = null;
  }
});
```
And in offscreen.js, change incoming command guard from `msg.to !== "offscreen"` is correct, but the SW re-broadcasts the SAME `{to:"offscreen"}` msg via `chrome.runtime.sendMessage(msg)`, which the offscreen receives. Content→SW uses `{to:"offscreen"}`; SW forwards verbatim. Good. Offscreen→content uses `{from:"offscreen"}`; SW forwards via tabs.sendMessage.

- [ ] **Step 3: Commit (integration verified in Task 6/7)**

```bash
git add extension/offscreen/ extension/background.js
git commit -m "Offscreen host runs AudioQueue + SW relay (addressed, session-owned)"
```

---

## Task 5: Wire content.js to the proxy + transport

**Files:**
- Modify: `extension/manifest.json` (content_scripts list)
- Modify: `extension/pdfviewer/viewer.html`
- Modify: `extension/content/content.js`
- Test: existing highlighter/e2e suite + Task 6 csp test.

- [ ] **Step 1: Update content_scripts to load the new modules and drop the engine from the page**

In `extension/manifest.json` content_scripts.js, replace `audio_queue.js` with the proxy + interpolator:
```json
"js": [
  "content/highlighter.js",
  "content/clock_interpolator.js",
  "content/audio_queue_proxy.js",
  "content/mp3.js",
  "content/player.js",
  "content/stream_sequencer.js",
  "content/content.js"
],
```
(Remove `content/audio_queue.js` — the page no longer hosts the engine.) Mirror the same change in `extension/pdfviewer/viewer.html` `<script>` order (replace audio_queue.js with clock_interpolator.js + audio_queue_proxy.js).

- [ ] **Step 2: Build the page-side transport (runtime messaging) and use the proxy in start()**

In `extension/content/content.js`, add a transport factory near the top of the IIFE:
```js
  // Transport for the offscreen audio host: send via chrome.runtime (SW relays
  // to offscreen); receive host events via chrome.runtime.onMessage.
  function makeAudioTransport() {
    const handlers = [];
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg?.from === "offscreen") handlers.forEach((h) => h(msg));
    });
    return {
      send: (m) => chrome.runtime.sendMessage({ to: "offscreen", ...m }),
      onMessage: (h) => handlers.push(h),
    };
  }
  let audioTransport = null;
```
Replace `queue = new NS.AudioQueue();` in `start()` with:
```js
    audioTransport = audioTransport || makeAudioTransport();
    const sessionId = "ra-" + Date.now() + "-" + Math.floor(Math.random() * 1e6);
    queue = new NS.AudioQueueProxy(audioTransport, sessionId);
```
Everything else (`queue.setSpeed`, `queue.onWordAdvance`, `await queue.start()`, `queue.enqueueSentence` via the sequencer, prev/next/etc.) keeps working because the proxy mirrors the AudioQueue surface.

- [ ] **Step 3: Make download async (encode happens offscreen now)**

Replace `downloadMp3()` in `content.js` with:
```js
  async function downloadMp3() {
    if (!queue) return;
    try {
      const { mp3 } = await queue.getMp3();
      if (!mp3 || mp3.byteLength === 0) { player?.setError("Nothing to download yet."); return; }
      const blob = new Blob([mp3], { type: "audio/mpeg" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url; a.download = `readaloud-${Date.now()}.mp3`;
      document.documentElement.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    } catch (e) {
      player?.setError("Download failed: " + (e?.message || e));
    }
  }
```
(`ensureLameLoaded`/`inject_lame` are no longer needed on the page — lamejs runs in the offscreen doc. Remove `ensureLameLoaded` and the `inject_lame` usage; keep the background `inject_lame` handler removal for a later cleanup task to avoid churn.)

- [ ] **Step 4: Run the existing highlighter + UI e2e to catch regressions**

Run: `cd tests/e2e && npx playwright test wikipedia_readaloud end_of_stream --workers=1 --reporter=line`
Expected: PASS (player mounts, highlight advances via the new clock path, end-of-stream reflects). If the smoke (offscreen audio advancing under headless+mute) failed in Task 1, these may need `HEADED=1 MUTE=0`; gate accordingly.

- [ ] **Step 5: Commit**

```bash
git add extension/manifest.json extension/pdfviewer/viewer.html extension/content/content.js
git commit -m "content.js: play via AudioQueueProxy/offscreen; async MP3 download"
```

---

## Task 6: CSP regression test (the bug)

**Files:**
- Test: `tests/e2e/csp_media_src.spec.ts`

- [ ] **Step 1: Write the regression test**

`tests/e2e/csp_media_src.spec.ts`:
```ts
import { test, expect } from "@playwright/test";
import { launchExtensionContext } from "./launch";
import path from "node:path";
import { spawn, ChildProcessByStdio } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { Readable } from "node:stream";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, "../..");
const SERVER_URL = "http://127.0.0.1:8788";
let server: ChildProcessByStdio<null, Readable, Readable> | null = null;
test.beforeAll(async () => {
  try { if ((await fetch(`${SERVER_URL}/voices`)).ok) return; } catch {}
  server = spawn(path.join(REPO, ".venv/bin/python"),
    ["-m", "uvicorn", "server.app:app", "--host", "127.0.0.1", "--port", "8788", "--log-level", "warning"],
    { cwd: REPO, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, PYTORCH_ENABLE_MPS_FALLBACK: "1" } });
  for (let i = 0; i < 30; i++) { try { if ((await fetch(`${SERVER_URL}/voices`)).ok) return; } catch {} await new Promise((r) => setTimeout(r, 500)); }
  throw new Error("server did not start");
});
test.afterAll(() => { if (server) server.kill("SIGTERM"); });

test("reads play on a media-src 'self' CSP page (offscreen audio)", async () => {
  test.setTimeout(120_000);
  const profile = path.join("/tmp", "readaloud-csp-" + Date.now());
  const ctx = await launchExtensionContext(profile);
  const page = await ctx.newPage();
  await page.route("https://csp.test/**", (route) =>
    route.fulfill({
      status: 200,
      headers: { "content-type": "text/html", "content-security-policy": "default-src 'self'; media-src 'self'" },
      body: "<!doctype html><html><body><p>The market fell sharply today. Investors worried about rates.</p></body></html>",
    }));
  await page.goto("https://csp.test/", { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => document.documentElement.getAttribute("data-readaloud-ready") === "1", null, { timeout: 15_000 });
  await page.evaluate(() => {
    const t = (document.querySelector("p") as HTMLElement).innerText;
    document.dispatchEvent(new CustomEvent("readaloud:test-start", { detail: { text: t } }));
  });
  await page.waitForFunction(() => !!document.getElementById("ra-player-host"), null, { timeout: 20_000 });
  // The bug was: time-played frozen at 0:00. Assert elapsed advances.
  const advanced = await page.waitForFunction(() => {
    const root = document.getElementById("ra-player-host")?.shadowRoot;
    const t = root?.getElementById("time")?.textContent || "";
    const m = t.match(/^(\d+):(\d+)/);
    return !!m && (parseInt(m[1]) * 60 + parseInt(m[2])) > 0;
  }, null, { timeout: 90_000 }).then(() => true).catch(() => false);
  expect(advanced).toBe(true);
  await ctx.close();
});
```

- [ ] **Step 2: Run it**

Run: `cd tests/e2e && npx playwright test csp_media_src --workers=1 --reporter=line`
Expected: PASS — playback advances on a CSP page that previously froze (MediaError 4).

- [ ] **Step 3: Commit**

```bash
git add tests/e2e/csp_media_src.spec.ts
git commit -m "Regression test: reads play on a media-src 'self' CSP page via offscreen audio"
```

---

## Task 7: UX hardening — clear error instead of frozen "playing"

**Files:**
- Modify: `extension/content/audio_queue_proxy.js` (relay host errors)
- Modify: `extension/offscreen/offscreen.js` (emit error if all buffers fail / engine reports)
- Modify: `extension/content/content.js` (surface error in player)
- Test: `tests/e2e/audio_proxy_protocol.spec.ts` (add an error-event case)

- [ ] **Step 1: Add an error event to the proxy**

In `audio_queue_proxy.js` `_onHostMessage`, add:
```js
      } else if (m.type === "ra-audio:error") {
        this.onError?.(m.message);
```
and declare `this.onError = null;` in the constructor.

- [ ] **Step 2: Emit error from offscreen when nothing can play**

In `offscreen.js`, when the AudioQueue's `_onAudioError` exhausts buffers with end-of-stream and nothing ever played, send `ra-audio:error`. Concretely, in `newQueue`, wrap the engine's error path: after `queue.markEndOfStream()` if `queue.totalScheduledDuration() > 0` but `queue.currentTime()` never advanced past 0 within 3s, `send("ra-audio:error", { message: "Audio could not be played on this page." })`. Implement as a watchdog timer armed on first enqueue and cleared on first clock with `mediaPos > 0`.

```js
  // (inside newQueue, after creating queue)
  let watchdog = null;
  queue._armWatchdog = () => {
    if (watchdog) return;
    watchdog = setTimeout(() => {
      if (queue && queue.currentTime() <= 0.001 && queue.totalScheduledDuration() > 0) {
        send("ra-audio:error", { message: "Audio could not be played." });
      }
    }, 4000);
  };
  const realEnqueue = queue.enqueueSentence.bind(queue);
  queue.enqueueSentence = (...a) => { realEnqueue(...a); queue._armWatchdog(); };
```

- [ ] **Step 3: Surface it in content.js**

In `content.js` `start()`, after creating the proxy:
```js
    queue.onError = (message) => { player?.setError(message || "Audio error."); player?.setPlaybackPhase("idle"); };
```

- [ ] **Step 4: Add a protocol test for the error path**

Append to `audio_proxy_protocol.spec.ts` a test that injects `{type:"ra-audio:error", sessionId, message}` and asserts `onError` fires with the message.

- [ ] **Step 5: Run + commit**

Run: `cd tests/e2e && npx playwright test audio_proxy_protocol --workers=1 --reporter=line`
Expected: PASS.
```bash
git add extension/content/audio_queue_proxy.js extension/offscreen/offscreen.js extension/content/content.js tests/e2e/audio_proxy_protocol.spec.ts
git commit -m "UX: surface a clear audio error instead of a frozen 'playing'"
```

---

## Task 8: Migrate the existing audio test suite

**Files:**
- Modify: `tests/e2e/audio_queue_buffering.spec.ts`, `end_of_stream.spec.ts`, `speed_and_nav.spec.ts`, `audio_error_recovery.spec.ts`, `append.spec.ts`, `mp3_download.spec.ts`

The AudioQueue engine is unchanged and still loaded via `addScriptTag` in these unit tests, so they keep passing AS-IS (they test the engine in `about:blank`, which is exactly where it still runs in unit form). **Verify** this, and only change tests that referenced page-side download (`mp3_download` may now assert via the proxy/offscreen path or stay as an engine `getAllSamples` test).

- [ ] **Step 1: Run the full suite**

Run: `cd tests/e2e && npx playwright test --reporter=line`
Expected: engine unit specs PASS unchanged; e2e specs PASS via the offscreen path. Triage any failure to either (a) a real regression or (b) a test that assumed page-side audio and needs the proxy.

- [ ] **Step 2: Fix only what genuinely broke**, keeping engine tests on the engine and routing playback assertions through the player UI.

- [ ] **Step 3: Commit**

```bash
git add tests/e2e
git commit -m "Migrate test suite to the offscreen-audio paradigm"
```

---

## Task 9: Cleanup dead page-side audio paths

**Files:**
- Modify: `extension/background.js` (remove `inject_lame` handler), `extension/content/content.js` (remove `ensureLameLoaded`)

- [ ] **Step 1:** Remove the now-unused `inject_lame` handler in `background.js` and `ensureLameLoaded` in `content.js` (MP3 encoding moved to the offscreen doc). Verify `vendor/lame.min.js` is only referenced by `offscreen.html`.
- [ ] **Step 2:** Run the full suite. Expected: PASS.
- [ ] **Step 3:** Commit: `git commit -am "Remove page-side lamejs injection (encoding moved offscreen)"`.

---

## Self-Review

**1. Spec coverage** (vs `docs/offscreen-audio-plan.md`):
- Single-active-read + SW owner → Task 1 (ensureOffscreen) + Task 4 (`_audioOwner`, tabs.onRemoved) ✓
- Sparse phase-tagged clock + local interpolation → Task 2 (ClockInterpolator) + Task 3 (proxy) + Task 4 (emitClock throttle) ✓
- PCM (not blob URL) crosses to offscreen; blob minted offscreen → Task 3 (ArrayBuffer) + Task 4 (`new Float32Array(msg.audio)` → engine builds WAV) ✓
- Idempotent createDocument → Task 1 Step 4 ✓
- Download offscreen → Task 4 (get-mp3) + Task 5 Step 3 ✓
- Engine stays context-agnostic; unit tests survive → Task 8 ✓
- CSP regression test → Task 6 ✓
- Lifecycle test → Task 1 ✓
- UX hardening → Task 7 ✓
- Smoke (headless+mute advances) → Task 1 Step 6 / flagged in Task 5 Step 4 ✓

**2. Placeholder scan:** Task 7 Step 2 (watchdog) and Task 8 (triage) are the least-literal; both include concrete code/commands. Task 7 watchdog code is provided. Acceptable.

**3. Type consistency:** message `type` strings (`ra-audio:reset/enqueue/play/pause/prev/next/setSpeed/setVolume/end-of-stream/reopen-for-append/stop/get-mp3` and host `ra-audio:clock/autoplay-blocked/mp3/error`) are used consistently across proxy (Task 3), offscreen (Task 4), content transport (Task 5). `sessionId` carried everywhere; SW routes by `to`/`from`. Proxy surface matches what content.js calls (verified against content.js:157-257). One gap fixed: content.js reads `queue.endOfStream` (proxy exposes it) and `queue.playbackRate` is read in offscreen's emitClock (AudioQueue has `playbackRate`), not on the proxy — proxy stores `_rate` but emitClock runs offscreen on the real queue, so OK.

**Known risk carried forward:** large PCM messages (Task 3 ships ArrayBuffer content→SW→offscreen). Accepted for v1 per design; revisit by routing SSE audio SW→offscreen directly if profiling shows it bites.
