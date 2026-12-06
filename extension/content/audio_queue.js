/**
 * Audio playback queue backed by HTMLAudioElement.
 *
 * Registers `window.__ReadAloud.AudioQueue` (skipped if present). The class
 * holds the sentences' audio and word timings and plays them one after
 * another; two module-private helpers, float32ToWavBlob and writeStr, build
 * the WAV data. It runs in the offscreen document (see offscreen/offscreen.js)
 * and is mirrored on the page by AudioQueueProxy.
 *
 * Each "sentence" arrives as a Float32 PCM buffer + the server's per-word
 * timing. We encode it to a WAV blob and play it through an <audio> element.
 *
 * Why <audio> instead of AudioBufferSourceNode? Speed changes via
 * HTMLMediaElement.playbackRate preserve pitch (preservesPitch=true is the
 * browser default). AudioBufferSourceNode.playbackRate is a pure time scale,
 * which shifts pitch — i.e. the "squeaky chipmunk" effect.
 *
 * Time semantics:
 *   - currentTime()  -> media position in the OVERALL read (in
 *     buffer-seconds at rate=1; rate-independent). Goes down on prev/next,
 *     freezes during buffering, advances steadily during playback.
 *   - totalScheduledDuration() -> sum of generated buffer durations
 *     (rate-independent). The user-visible total = this + a server-side
 *     remaining-words estimate that content.js layers on top.
 *
 * Alignment is stored in media-position units, so word activation is
 * independent of playback rate and survives sentence jumps cleanly.
 */

(function () {
  const NS = (window.__ReadAloud ||= {});
  if (NS.AudioQueue) return;

  // 1 s window after a "prev" click during which a second click is treated
  // as "go further back" regardless of how far we have replayed into the
  // current sentence. Without this, a second click after ~0.5 s lands inside
  // the just-restarted sentence and the user can't escape it.
  const PREV_DOUBLECLICK_MS = 1000;

  /**
   * The queue of sentence buffers and the single <audio> element that plays
   * them.
   * State: _buffers (array in enqueue order of {url (blob URL of a WAV),
   * duration (s), words, sentenceIdx, samples (Float32Array), sampleRate
   * (Hz)}); alignment (flat array of {mediaStart, mediaEnd, globalIdx, text,
   * sentenceIdx}, media seconds); globalIdxCounter (next word index);
   * playbackRate (1.0) and volume (1.0); _currentBufferIdx (-1 = none);
   * _audio (the element, null until start); _wantPlaying (true; false after
   * pause or a blocked autoplay); _mediaPositionAtCurrentStart (seconds
   * before the current buffer); endOfStream; _lastPrevClickTs; callbacks
   * onWordAdvance(idx, alignment, pos) and onAutoplayBlocked (null until
   * set); _rafHandle; _started.
   */
  class AudioQueue {
    /** Create an empty, not-yet-started queue. */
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

    /**
     * Create the audio element, start the per-frame tick, and begin playing
     * buffer 0 if sentences were enqueued earlier.
     * @returns {Promise<void>} Does nothing if already started.
     */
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

    /**
     * Build an <audio> element with preload "auto", the current volume and
     * rate, pitch preservation on, and listeners that call `_onAudioEnded` on
     * "ended" and `_onAudioError` on "error".
     * @returns {HTMLAudioElement}
     */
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

    /**
     * Add one sentence of audio and its word timings to the queue.
     * An invalid sample rate (not a finite number, or <= 0) is replaced by
     * 24000 with a console warning. Duration = samples / sampleRate. Word
     * media times = (sum of the durations of all earlier buffers) + the
     * word's start/end; globalIdx values continue from the previous word. A
     * missing/null `words` adds no words. If started and nothing is playing
     * yet (no current buffer), playback starts with buffer 0; if the last
     * buffer had ended playing and this is the next one, playback continues
     * into it.
     * @param {Float32Array} float32Audio Mono samples, nominal range -1..1.
     * @param {number} sampleRate Sample rate in Hz (Kokoro uses 24000).
     * @param {Array<{text:string, start:number, end:number}>} [words] Word
     *   timings in seconds relative to this sentence's start.
     * @param {number} sentenceIdx Sentence index stored with each word.
     * @returns {void}
     */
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

    /**
     * Switch the audio element to a buffer and play it from its start.
     * Ignored if the element does not exist or bufferIdx is outside
     * 0..buffers.length-1. Updates the current index and the media offset of
     * its start, applies the current rate, and calls play() only if
     * _wantPlaying is true. If play() is rejected with NotAllowedError,
     * _wantPlaying becomes false and onAutoplayBlocked is called; other
     * rejections are only logged.
     * @param {number} bufferIdx Buffer index, integer.
     * @returns {void}
     */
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

    /** "ended" handler: loads the next buffer if there is one, otherwise does
     *  nothing (the next enqueue continues playback). @returns {void} */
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

    /**
     *  "error" handler. Does nothing if there is no current buffer or the
     *  element has no error code; otherwise logs a warning and loads the next
     *  buffer if one exists. @returns {void}
     *
     *  An undecodable buffer (malformed WAV) fires 'error' instead of 'ended'.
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

    /** Set the volume on the queue and on the element if it exists. No
     *  clamping here. @param {number} v Volume, nominally 0 to 1. @returns {void} */
    setVolume(v) {
      this.volume = v;
      if (this._audio) this._audio.volume = v;
    }

    /** Set the playback rate on the queue and on the element if it exists
     *  (pitch is preserved). @param {number} r Speed multiplier, e.g. 1.5.
     *  @returns {void} */
    setSpeed(r) {
      this.playbackRate = r;
      if (this._audio) this._audio.playbackRate = r;
    }

    /** Pause: _wantPlaying becomes false and the element (if any) is paused.
     *  @returns {void} */
    pause() {
      this._wantPlaying = false;
      this._audio?.pause();
    }

    /** Resume: _wantPlaying becomes true and, if the element exists and is
     *  paused, play() is called (a rejection is ignored). @returns {void} */
    resume() {
      this._wantPlaying = true;
      if (this._audio && this._audio.paused) {
        this._audio.play().catch(() => {});
      }
    }

    /** Release everything: cancel the tick, pause and drop the element, revoke
     *  every blob URL, and clear buffers, alignment, indexes, counters and the
     *  end-of-stream flag. The queue can be started again afterwards.
     *  @returns {void} */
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

    /** Mark that no more sentences will be added (endOfStream = true).
     *  @returns {void} */
    markEndOfStream() { this.endOfStream = true; }

    /**
     *  Sets endOfStream to false. @returns {void}
     *
     *  Re-open the queue for an appended block: clear the end-of-stream flag so
     *  the buffering/finished logic resumes. The actual auto-resume into the
     *  next buffer happens in enqueueSentence (append-after-finish branch). */
    reopenForAppend() {
      this.endOfStream = false;
    }

    /**
     * Concatenate all retained PCM (in buffer order) for download.
     * Assumes a single sample rate (Kokoro is always 24 kHz); uses the first
     * buffer's rate (24000 if it is falsy).
     * @returns {{samples: Float32Array, sampleRate: number}} Samples joined in
     *   enqueue order, sample rate in Hz. With no buffers: an empty array and
     *   24000.
     */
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

    /** @returns {boolean} true if at least one sentence has been enqueued. */
    hasMedia() {
      return this._buffers.length > 0;
    }

    /**
     * Position in media-seconds (rate-independent), measured across the
     * whole read.
     * @returns {number} Seconds: 0 if no buffer is current; otherwise the
     *   total duration of the earlier buffers plus the element's position in
     *   the current one (limited to that buffer's duration; 0 without an element).
     */
    currentTime() {
      if (this._currentBufferIdx < 0) return 0;
      const intoCurrent = this._audio
        ? Math.min(this._audio.currentTime || 0, this._buffers[this._currentBufferIdx]?.duration || 0)
        : 0;
      return this._mediaPositionAtCurrentStart + intoCurrent;
    }

    /** Total media-seconds of generated audio (rate-independent).
     *  @returns {number} Sum of all buffer durations in seconds; 0 if empty. */
    totalScheduledDuration() {
      let t = 0;
      for (const b of this._buffers) t += b.duration;
      return t;
    }

    /**
     * Whether playback is waiting for more audio.
     * @returns {boolean} true only if started with an element, end of stream
     *   not marked, the element has ended, and the current buffer is the last.
     */
    isBuffering() {
      if (!this._audio || !this._started) return false;
      if (this.endOfStream) return false;
      const atEndOfCurrent = this._audio.ended;
      const noMore = this._currentBufferIdx >= this._buffers.length - 1;
      return atEndOfCurrent && noMore;
    }

    /**
     * Current phase, checked in this order: "playback_done" if `isFinished()`;
     * "idle" if there is no element, not started, or no current buffer;
     * "buffering" if `isBuffering()`; "idle" if the element is paused;
     * otherwise "playing".
     * @returns {"idle"|"playing"|"buffering"|"playback_done"}
     */
    playbackPhase() {
      if (this.isFinished()) return "playback_done";
      if (!this._audio || !this._started || this._currentBufferIdx < 0) return "idle";
      if (this.isBuffering()) return "buffering";
      if (this._audio.paused) return "idle";
      return "playing";
    }

    /**
     * Whether playback is completely over.
     * @returns {boolean} true only if the element exists, end of stream is
     *   marked, the current buffer is the last, and the element has ended, has
     *   duration exactly 0, or has an error.
     */
    isFinished() {
      if (!this._audio) return false;
      if (!this.endOfStream) return false;
      const noMore = this._currentBufferIdx >= this._buffers.length - 1;
      // An errored tail buffer never fires 'ended' and has no duration — count
      // it as finished so an undecodable last sentence doesn't hang the player.
      return noMore && (this._audio.ended || this._audio.duration === 0 || !!this._audio.error);
    }

    /**
     * Jump to the start of the previous sentence's buffer. Two-click logic:
     * if a second prev is clicked within PREV_DOUBLECLICK_MS, always step
     * back one buffer (even if we already restarted the current one).
     * Rules: does nothing with no buffers. A call less than 1000 ms after the
     * previous call goes to buffer max(0, current - 1). Otherwise, if more
     * than 0.5 s of the current buffer has played or the current buffer is
     * index 0, the current buffer is restarted; else it goes to current - 1.
     * With no current buffer the current index is treated as 0.
     * @returns {void}
     */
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

    /** Jump to the start of the next buffer. Does nothing with no buffers or
     *  when already on the last one (no wrap-around). With no current buffer
     *  the current index is treated as 0. @returns {void} */
    nextSentence() {
      if (this._buffers.length === 0) return;
      const cur = this._currentBufferIdx < 0 ? 0 : this._currentBufferIdx;
      const target = Math.min(this._buffers.length - 1, cur + 1);
      if (target === cur) return;
      this._loadBuffer(target);
    }

    /**
     * Per-animation-frame step: finds the active word (first alignment entry
     * with mediaStart <= position < mediaEnd; -1 if none), calls
     * onWordAdvance(activeIdx, alignment, position) if set, and schedules the
     * next frame.
     * @returns {void}
     */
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

  /**
   * Encode mono float samples as a 16-bit PCM WAV file.
   * Samples are clamped to [-1, 1]; negatives are scaled by 32768 and
   * non-negatives by 32767. The file has a 44-byte header followed by
   * 2 bytes per sample, little-endian.
   * @param {Float32Array} f32 Samples.
   * @param {number} sampleRate Sample rate in Hz (written into the header).
   * @returns {Blob} Blob of type "audio/wav".
   */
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

  /**
   * Write an ASCII string into a DataView, one byte per character (the low
   * 8 bits of each char code).
   * @param {DataView} view Target.
   * @param {number} offset Byte offset to start at.
   * @param {string} str Text to write.
   * @returns {void}
   */
  function writeStr(view, offset, str) {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
  }

  NS.AudioQueue = AudioQueue;
})();
