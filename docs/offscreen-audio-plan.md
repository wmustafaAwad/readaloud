# Offscreen-audio migration — design & plan

## Why
On pages whose CSP has `media-src 'self'` (e.g. anthropic.com), the content
script's `<audio>` element cannot load our `blob:` WAV URL — the **page's** CSP
governs that media load — so it fails with `MediaError 4` and playback freezes.
Confirmed deterministically (a `media-src 'self'` page yields `error:4` for a
blob `<audio>`).

Fix: play audio in a `chrome.offscreen` document (extension origin → extension
CSP allows `blob:`, page CSP cannot reach it).

## Architecture (single-active-read)
- **content.js** keeps: selection capture, Highlighter, Player (shadow-DOM UI),
  StreamSequencer, SSE consumption. Replaces the local AudioQueue with an
  **AudioQueueProxy** that (a) sends commands to the offscreen doc via the SW,
  (b) receives sparse clock/phase updates, (c) interpolates currentTime locally
  (phase-aware) to drive highlight + UI at 60fps.
- **service worker (background.js)** owns: the single offscreen document
  (idempotent ensureOffscreen), the `{tabId, sessionId}` playback owner, and
  relays messages content↔offscreen (addressed by tabId; no broadcast leakage).
  Tears down on owner tab close.
- **offscreen/offscreen.{html,js}** hosts the AudioQueue (the existing engine,
  context-agnostic) + lamejs for MP3 encode. Builds WAV blobs in the extension
  origin and plays them. Emits clock/phase updates + acks.

## Message protocol (all carry `sessionId`)
content → SW → offscreen:
- `ra-audio:reset {sessionId}` — new read; clear queue/state.
- `ra-audio:enqueue {sessionId, audio(Float32 as ArrayBuffer), sampleRate, words, idx}`
- `ra-audio:play | pause | prev | next | restart-load | setSpeed{r} | setVolume{v}`
- `ra-audio:end-of-stream {sessionId}` / `reopen-for-append {sessionId}`
- `ra-audio:get-mp3 {sessionId}` → reply `{mp3: ArrayBuffer}` (encoded offscreen)

offscreen → SW → content (addressed to owner tab):
- `ra-audio:clock {sessionId, mediaPos, rate, phase, total, activeIdx, stamp}`
  on every transition + ~10Hz while playing.
- `ra-audio:autoplay-blocked {sessionId}`
- `ra-audio:error {sessionId, message}`

## Interpolator (content.js, pure module)
Given last `{mediaPos, rate, phase, stamp}`:
- phase==="playing": pos = mediaPos + (now - stamp)/1000 * rate
- else: pos = mediaPos (frozen)
- new update always replaces the model; backward mediaPos snaps (seek).
Drives highlighter.setActive(activeIdx-from-alignment) + player time.

## Mitigated pitfalls (from 3-agent review)
1. one-offscreen-doc vs per-tab → single-active-read + sessionId + SW owner.
2. 60fps clock over the bus → sparse phase-tagged updates + local interpolation.
3. blob-URL origin → send PCM, mint blob offscreen.
4. large audio messages → accept v1 (PCM content→SW→offscreen); revisit by
   routing SSE audio SW→offscreen directly if it bites.
5. MP3 download stranded → encode offscreen, return MP3 bytes.
6. createDocument races → hasDocument-gated + in-flight-promise, idempotent.
7. SW eviction → playing AUDIO_PLAYBACK doc keeps SW alive; commands re-wake SW
   + ensureOffscreen on every relay; ack/retry like the SSE port.
8. autoplay in offscreen → AUDIO_PLAYBACK usually exempt; if NotAllowedError,
   relay → "click ⏵ to start" (existing UX), retried on user gesture.
9. teardown races → keep doc warm, reset per session, drop stale-session msgs,
   close on owner-tab removal.

## Test tiers
- T1 engine unit (about:blank, no real audio where possible): existing
  audio_queue specs stay (engine is context-agnostic).
- T2 NEW pure units: proxy/protocol (mock transport), interpolator.
- T3 e2e (real extension): **csp_media_src regression** (page.route media-src
  'self' → playback advances), lifecycle, plus existing shadow-DOM/highlighter
  e2e (wikipedia, end_of_stream integration, append_download, audio_only,
  pdf_viewer).
- First: smoke-test that offscreen audio advances under --headless=new --mute-audio.

## UX hardening
- Player shows a clear error if offscreen create fails / all buffers error /
  autoplay blocked, instead of a frozen "playing".
