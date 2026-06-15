// Audio playback queue backed by HTMLAudioElement.
//
// Each "sentence" arrives as a Float32 PCM buffer + the server's per-word
// timing. We encode it to a WAV blob and play it through an <audio> element.
//
// Why <audio> instead of AudioBufferSourceNode? Speed changes via
// HTMLMediaElement.playbackRate preserve pitch (preservesPitch=true is the
// browser default). AudioBufferSourceNode.playbackRate is a pure time scale,
// which shifts pitch — i.e. the "squeaky chipmunk" effect.
//
// Time semantics:
//   - currentTime()  -> media position in the OVERALL read (in
//     buffer-seconds at rate=1; rate-independent). Goes down on prev/next,
//     freezes during buffering, advances steadily during playback.
//   - totalScheduledDuration() -> sum of generated buffer durations
//     (rate-independent). The user-visible total = this + a server-side
//     remaining-words estimate that content.js layers on top.
//
// Alignment is stored in media-position units, so word activation is
// independent of playback rate and survives sentence jumps cleanly.

(function () {
  const NS = (window.__ReadAloud ||= {});
  if (NS.AudioQueue) return;

  // 1 s window after a "prev" click during which a second click is treated
  // as "go further back" regardless of how far we have replayed into the
  // current sentence. Without this, a second click after ~0.5 s lands inside
  // the just-restarted sentence and the user can't escape it.
  const PREV_DOUBLECLICK_MS = 1000;

  class AudioQueue {
    constructor() {
      // Raw audio data + alignment. Indexed by enqueue order.
      // [{ url, duration, words: [{text, start, end, globalIdx, mediaStart, mediaEnd}], sentenceIdx }]
      this._buffers = [];

      // Flat alignment in media-position units, for the active-word tick.
      this.alignment = [];

      this.globalIdxCounter = 0;
      this.playbackRate = 1.0;
      this.volume = 1.0;

      // Playback state.
      this._currentBufferIdx = -1;
      this._audio = null;     // active <audio> element
      this._wantPlaying = true;
      this._mediaPositionAtCurrentStart = 0; // sum of buffer durations before _currentBufferIdx

      this.endOfStream = false;
      this._lastPrevClickTs = 0;

      this.onWordAdvance = null;
      this.onAutoplayBlocked = null;

      this._rafHandle = null;
      this._started = false;
    }

    async start() {
      if (this._started) return;
      this._audio = this._makeAudioElement();
      this._started = true;
      this._tick();
      // If buffers were enqueued before start(), kick off playback.
      if (this._buffers.length > 0 && this._currentBufferIdx < 0) {
        this._loadBuffer(0);
      }
    }

    _makeAudioElement() {
      const a = new Audio();
      a.preload = "auto";
      a.volume = this.volume;
      a.playbackRate = this.playbackRate;
      try { a.preservesPitch = true; } catch (_) {}
      try { a.mozPreservesPitch = true; } catch (_) {}
      a.addEventListener("ended", () => this._onAudioEnded());
      a.addEventListener("error", () => this._onAudioError());
      return a;
    }

    enqueueSentence(float32Audio, sampleRate, words, sentenceIdx) {
      // A WAV with a non-positive / non-finite sample rate is undecodable —
      // the <audio> element rejects it with MediaError SRC_NOT_SUPPORTED, which
      // (before the 'error'-recovery below) froze the whole read. Kokoro is
      // always 24 kHz; fall back to that rather than enqueue a poison buffer.
      if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
        console.warn("[readaloud] enqueueSentence: invalid sampleRate", sampleRate, "→ using 24000");
        sampleRate = 24000;
      }
      const duration = float32Audio.length / sampleRate;
      const wavBlob = float32ToWavBlob(float32Audio, sampleRate);
      const url = URL.createObjectURL(wavBlob);

      // Sum of all prior buffer durations = media offset where this sentence starts.
      let mediaOffset = 0;
      for (const b of this._buffers) mediaOffset += b.duration;

      const stored = (words || []).map((w) => {
        const idx = this.globalIdxCounter++;
        const entry = {
          text: w.text,
          start: w.start,
          end: w.end,
          globalIdx: idx,
          mediaStart: mediaOffset + w.start,
          mediaEnd: mediaOffset + w.end,
        };
        // Mirror into the flat alignment for fast tick lookup.
        this.alignment.push({
          mediaStart: entry.mediaStart,
          mediaEnd: entry.mediaEnd,
          globalIdx: entry.globalIdx,
          text: entry.text,
          sentenceIdx,
        });
        return entry;
      });

      // Retain raw PCM (+ rate) so Download can concatenate and MP3-encode the
      // whole media later. The WAV blob URL is still what <audio> plays.
      this._buffers.push({ url, duration, words: stored, sentenceIdx, samples: float32Audio, sampleRate });

      if (this._currentBufferIdx < 0 && this._started) {
        // First sentence ever enqueued — kick off playback.
        this._loadBuffer(0);
      } else if (
        this._started &&
        this._audio &&
        this._audio.ended &&
        this._currentBufferIdx === this._buffers.length - 2
      ) {
        // Append-after-finish: we'd played everything and stopped at the tail;
        // a freshly appended buffer should resume playback into it.
        this._loadBuffer(this._buffers.length - 1);
      }
    }

    _loadBuffer(bufferIdx) {
      if (!this._audio) return;
      if (bufferIdx < 0 || bufferIdx >= this._buffers.length) return;
      this._currentBufferIdx = bufferIdx;
      // Sum of durations BEFORE this buffer — useful for position math.
      let off = 0;
      for (let i = 0; i < bufferIdx; i++) off += this._buffers[i].duration;
      this._mediaPositionAtCurrentStart = off;

      this._audio.src = this._buffers[bufferIdx].url;
      this._audio.currentTime = 0;
      this._audio.playbackRate = this.playbackRate;
      try { this._audio.preservesPitch = true; } catch (_) {}
      if (this._wantPlaying) {
        this._audio.play().catch((e) => {
          if (e && e.name === "NotAllowedError") {
            this._wantPlaying = false;
            this.onAutoplayBlocked?.();
          } else {
            console.warn("[readaloud] play() rejected", e?.name || e);
          }
        });
      }
    }

    _onAudioEnded() {
      const next = this._currentBufferIdx + 1;
      if (next < this._buffers.length) {
        this._loadBuffer(next);
      } else {
        // Reached the end of currently-known media. If stream is closed we're
        // done; otherwise we'll resume when a new sentence is enqueued.
        // Note: enqueueSentence(0) re-kicks _loadBuffer if _currentBufferIdx
        // stays at the last index — we let the next enqueue advance it.
      }
    }

    /** An undecodable buffer (malformed WAV) fires 'error' instead of 'ended'.
     *  Recover the same way 'ended' does — skip to the next buffer — so a single
     *  bad sentence can't freeze the entire read (the reported "playing but time
     *  never advances" bug). The skipped sentence's alignment entries stay in
     *  place, so highlight indices don't shift; that sentence just isn't heard.
     *  Assigning a new src clears the element's error state and reloads. */
    _onAudioError() {
      // Ignore spurious 'error' events with no current buffer (e.g. src cleared
      // on stop) or no real MediaError — they're teardown noise, not an
      // undecodable buffer.
      if (this._currentBufferIdx < 0) return;
      const code = this._audio && this._audio.error ? this._audio.error.code : null;
      if (code == null) return;
      console.warn(
        "[readaloud] <audio> error on buffer", this._currentBufferIdx,
        "(MediaError", code + ") — skipping to next"
      );
      const next = this._currentBufferIdx + 1;
      if (next < this._buffers.length) {
        this._loadBuffer(next);
      }
      // else: nothing more known yet; a later enqueue / end-of-stream resolves
      // it (isFinished() treats an errored tail buffer as done).
    }

    setVolume(v) {
      this.volume = v;
      if (this._audio) this._audio.volume = v;
    }

    setSpeed(r) {
      this.playbackRate = r;
      if (this._audio) this._audio.playbackRate = r;
    }

    pause() {
      this._wantPlaying = false;
      this._audio?.pause();
    }

    resume() {
      this._wantPlaying = true;
      if (this._audio && this._audio.paused) {
        this._audio.play().catch(() => {});
      }
    }

    stop() {
      if (this._rafHandle) cancelAnimationFrame(this._rafHandle);
      this._rafHandle = null;
      if (this._audio) {
        try { this._audio.pause(); } catch (_) {}
        try { this._audio.src = ""; } catch (_) {}
        this._audio = null;
      }
      for (const b of this._buffers) {
        try { URL.revokeObjectURL(b.url); } catch (_) {}
      }
      this._buffers = [];
      this.alignment = [];
      this._currentBufferIdx = -1;
      this._mediaPositionAtCurrentStart = 0;
      this.globalIdxCounter = 0;
      this.endOfStream = false;
      this._started = false;
      this._lastPrevClickTs = 0;
    }

    markEndOfStream() { this.endOfStream = true; }

    /** Re-open the queue for an appended block: clear the end-of-stream flag so
     *  the buffering/finished logic resumes. The actual auto-resume into the
     *  next buffer happens in enqueueSentence (append-after-finish branch). */
    reopenForAppend() {
      this.endOfStream = false;
    }

    /** Concatenate all retained PCM (in buffer order) for download. Returns
     *  { samples: Float32Array, sampleRate }. Assumes a single sample rate
     *  (Kokoro is always 24 kHz); uses the first buffer's rate. */
    getAllSamples() {
      if (this._buffers.length === 0) return { samples: new Float32Array(0), sampleRate: 24000 };
      const sampleRate = this._buffers[0].sampleRate || 24000;
      let total = 0;
      for (const b of this._buffers) total += b.samples ? b.samples.length : 0;
      const out = new Float32Array(total);
      let off = 0;
      for (const b of this._buffers) {
        if (!b.samples) continue;
        out.set(b.samples, off);
        off += b.samples.length;
      }
      return { samples: out, sampleRate };
    }

    hasMedia() {
      return this._buffers.length > 0;
    }

    /** Position in media-seconds (rate-independent), measured across the
     *  whole read. */
    currentTime() {
      if (this._currentBufferIdx < 0) return 0;
      const intoCurrent = this._audio
        ? Math.min(this._audio.currentTime || 0, this._buffers[this._currentBufferIdx]?.duration || 0)
        : 0;
      return this._mediaPositionAtCurrentStart + intoCurrent;
    }

    /** Total media-seconds of generated audio (rate-independent). */
    totalScheduledDuration() {
      let t = 0;
      for (const b of this._buffers) t += b.duration;
      return t;
    }

    isBuffering() {
      if (!this._audio || !this._started) return false;
      if (this.endOfStream) return false;
      const atEndOfCurrent = this._audio.ended;
      const noMore = this._currentBufferIdx >= this._buffers.length - 1;
      return atEndOfCurrent && noMore;
    }

    /** Returns one of: "idle" | "playing" | "buffering" | "playback_done". */
    playbackPhase() {
      if (this.isFinished()) return "playback_done";
      if (!this._audio || !this._started || this._currentBufferIdx < 0) return "idle";
      if (this.isBuffering()) return "buffering";
      if (this._audio.paused) return "idle";
      return "playing";
    }

    isFinished() {
      if (!this._audio) return false;
      if (!this.endOfStream) return false;
      const noMore = this._currentBufferIdx >= this._buffers.length - 1;
      // An errored tail buffer never fires 'ended' and has no duration — count
      // it as finished so an undecodable last sentence doesn't hang the player.
      return noMore && (this._audio.ended || this._audio.duration === 0 || !!this._audio.error);
    }

    /** Jump to the start of the previous sentence's buffer. Two-click logic:
     *  if a second prev is clicked within PREV_DOUBLECLICK_MS, always step
     *  back one buffer (even if we already restarted the current one). */
    prevSentence() {
      if (this._buffers.length === 0) return;
      const wallNow = Date.now();
      const isRapidRepeat = (wallNow - this._lastPrevClickTs) < PREV_DOUBLECLICK_MS;
      this._lastPrevClickTs = wallNow;

      const cur = this._currentBufferIdx < 0 ? 0 : this._currentBufferIdx;
      const elapsedInCurrent = this._audio?.currentTime || 0;

      let target;
      if (isRapidRepeat) {
        target = Math.max(0, cur - 1);
      } else if (elapsedInCurrent > 0.5 || cur === 0) {
        target = cur;
      } else {
        target = cur - 1;
      }
      this._loadBuffer(target);
    }

    nextSentence() {
      if (this._buffers.length === 0) return;
      const cur = this._currentBufferIdx < 0 ? 0 : this._currentBufferIdx;
      const target = Math.min(this._buffers.length - 1, cur + 1);
      if (target === cur) return;
      this._loadBuffer(target);
    }

    _tick() {
      const pos = this.currentTime();
      let activeIdx = -1;
      for (const w of this.alignment) {
        if (w.mediaStart <= pos && pos < w.mediaEnd) { activeIdx = w.globalIdx; break; }
      }
      this.onWordAdvance?.(activeIdx, this.alignment, pos);
      this._rafHandle = requestAnimationFrame(() => this._tick());
    }
  }

  // ─── WAV encoding ────────────────────────────────────────────────────────

  function float32ToWavBlob(f32, sampleRate) {
    const numSamples = f32.length;
    const buffer = new ArrayBuffer(44 + numSamples * 2);
    const view = new DataView(buffer);
    // RIFF header
    writeStr(view, 0, "RIFF");
    view.setUint32(4, 36 + numSamples * 2, true);
    writeStr(view, 8, "WAVE");
    // fmt chunk
    writeStr(view, 12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);          // PCM
    view.setUint16(22, 1, true);          // mono
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    // data chunk
    writeStr(view, 36, "data");
    view.setUint32(40, numSamples * 2, true);
    // PCM samples (16-bit, little-endian)
    let off = 44;
    for (let i = 0; i < numSamples; i++) {
      const s = Math.max(-1, Math.min(1, f32[i]));
      view.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      off += 2;
    }
    return new Blob([buffer], { type: "audio/wav" });
  }

  function writeStr(view, offset, str) {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
  }

  NS.AudioQueue = AudioQueue;
})();
