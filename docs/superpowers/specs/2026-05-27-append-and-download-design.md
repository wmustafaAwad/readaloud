# Append ReadAloud + Download — Design

**Date:** 2026-05-27
**Status:** Draft (developed via the develop-feature framework: simulate → one round of questions → plan → build with sabotage-validated tests)

## Goals

1. **Append ReadAloud** — a third context-menu / popup action. Instead of replacing the current read (the existing "Read aloud" behavior), it generates audio + alignment for the newly selected text and **appends** it to the active read on the same tab, continuing the media position, word indices, highlighting, and player state. Useful for reading a tweet thread or several blocks on one page.

2. **Download** — a player-bar button that downloads the full current media (single block or all appended blocks, concatenated) as a single **MP3** file, encoded client-side.

## Decisions (from Phase-1 questions)

| # | Decision |
|---|---|
| MP3 encoding | **Client-side**, via a vendored `lamejs` encoder. No server round-trip. |
| Append with no active read | **Start fresh** — behaves exactly like "Read aloud". |
| Append after playback finished | **Auto-resume** — playback continues into the appended block. |
| Popup parity | Popup mirrors all three actions (Read / Append / Custom). Download is a player-bar button. |

## Feature 1: Append ReadAloud

### Context menu / popup
- `background.js` registers a third child item `MENU_APPEND` ("Append read aloud") between Read and Custom.
- Popup gains an "Append read aloud" button.
- Both send `{ cmd: "append", text, settings }` to the content script (via the same `sendStartToTab` / popup `sendStart` path, with an `append` flag).

### Content script (`content.js`)
- New `append({ text, settings })`:
  - If there is **no active read** (`!queue`), delegate to `start(...)`.
  - Otherwise, **do not** `cleanup()`. Keep the existing `queue`, `player`, `highlighter`.
  - Capture B's range (`captureSelectionRange`, with the existing connectedness validation).
  - `highlighter.appendRange(rangeB)` — wraps B's words, continuing `globalIdx` from the current `wordList` length; returns the appended count, added to `wrappedCount`.
  - `queue.reopenForAppend()` — clears `endOfStream` and arms auto-resume so that when B's first buffer is enqueued after the queue had finished, playback advances into it.
  - Open a **new** SSE stream for B's text (fresh `openStream`). B's `sentence` events call `queue.enqueueSentence` (appends; `globalIdxCounter` continues) and `highlighter.reconcileWithServerWords` (cursor continues). `done` re-marks `endOfStream`.
  - Server phase shows `generating` while B streams, then `generation_done`; it must not regress to `ready` mid-thread.

### Audio queue (`audio_queue.js`)
- `enqueueSentence` already appends buffers, continues `globalIdxCounter`, and accumulates `mediaStart/mediaEnd`. Add: if the audio had **ended** at the last buffer when a new buffer is enqueued (append-after-finish), load+play the new buffer (auto-resume).
- `reopenForAppend()`: `endOfStream = false`; if currently ended at the tail, set a flag so the next `enqueueSentence` resumes playback.
- Retain raw PCM for download: store `samples` (Float32Array) + `sampleRate` per buffer (the WAV blob URL is still used for `<audio>` playback). Memory: ~29 MB per 5 min at 24 kHz — acceptable.
- `getAllSamples()` → `{ samples: Float32Array (concatenated in buffer order), sampleRate }` for download.

### Highlighter (`highlighter.js`)
- `appendRange(range)` — same word-walking as `wrapRange`, but `globalIdx` starts at `this.wordList.length` (contiguous after any reconcile renumbering), and it does **not** reset mode / styles / existing wordList. Returns appended count.
- `reconcileWithServerWords` already keeps a persistent cursor across calls, so appended server words align to the appended wordList entries.

## Feature 2: Download (MP3)

### Vendored encoder
- `extension/vendor/lame.min.js` — the MIT-licensed `lamejs` MP3 encoder, vendored.
- **Loaded lazily**: not in the manifest `content_scripts` (avoids ~106 KB on every page). When Download is clicked and `window.lamejs` is absent, `content.js` asks `background.js` to `chrome.scripting.executeScript({ target: { tabId }, files: ["vendor/lame.min.js"] })` into the tab; the content script (same isolated world) then uses `window.lamejs`.
- `vendor/lame.min.js` added to `web_accessible_resources` (required for executeScript file injection of an extension resource into a tab is actually via files[], which doesn't need WAR — but listing it is harmless; confirm during build whether WAR is needed).

### Encoding + download (`content.js`)
- Player bar gains a **⬇ Download** button → `onDownload`.
- Handler: `const { samples, sampleRate } = queue.getAllSamples();` → ensure lamejs loaded → encode:
  - `new lamejs.Mp3Encoder(1, sampleRate, 128)` (mono, 128 kbps).
  - Convert Float32 → Int16, encode in 1152-sample blocks, flush.
  - `Blob(mp3Data, {type:"audio/mpeg"})` → `URL.createObjectURL` → click a temporary `<a download="readaloud-<timestamp>.mp3">`.
- Works for a single block (the pre-existing default) and for appended blocks (all buffers concatenated in order).
- Disabled / no-op if there are no buffers yet.

## Data flow (append + download)

```
Read aloud A ─► queue:[A0,A1]   highlighter.wordList:[0..n)   media:[0..tA)
Append B    ─► queue:[A0,A1,B0] highlighter.wordList:[0..m)   media:[0..tA+tB)
                 globalIdx + reconcile cursor continue; auto-resume if A ended
Download    ─► concat(A0.samples,A1.samples,B0.samples) ─► lamejs ─► .mp3
```

## Error handling
- Append with unreachable server → existing SSE error path on the player; the already-playing A is unaffected.
- Append range not found (selection lost) → player error, A unaffected.
- Download with no media → button no-op (and/or disabled).
- lamejs injection fails → player error "Could not load the MP3 encoder".

## Testing (sabotage-validated, per develop-feature)
- **audio_queue**: append-after-finish auto-resumes (new buffer plays); `getAllSamples` concatenates in order with correct total length; `reopenForAppend` clears `endOfStream`.
- **highlighter**: `appendRange` continues `globalIdx`; combined wordList stays contiguous; reconcile cursor spans both blocks.
- **mp3**: encode a known PCM (e.g., 0.2 s sine) → output begins with a valid MP3 frame header (0xFF 0xEx) and is non-empty. (Run in a page with lamejs loaded.)
- **e2e (Wikipedia)**: read block 1, then append block 2; assert the player's total time grew, both blocks' words are in `wordList`, and Download produces a non-empty `audio/mpeg` blob.
- Each fix sabotage-checked: break the behavior, confirm the test fails, restore, confirm it passes.

## Out of scope
- Cross-tab append (explicitly same-tab only).
- Server-side MP3.
- Re-ordering / removing appended blocks.
- Persisting downloads or media across page reloads.
