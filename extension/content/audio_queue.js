// Web Audio playback queue.
//
// Each "sentence" arrives as a Float32 PCM buffer + the server's per-word
// timing. We:
//   - Store the AudioBuffer in `_buffers` (the raw data, never released).
//   - Assign each word a stable globalIdx the first time we see it.
//   - "Schedule" segments by creating BufferSourceNodes. Segments can be
//     torn down and rebuilt — for speed changes or for sentence-jump —
//     without losing the underlying audio data or the globalIdx mapping.

(function () {
  const NS = (window.__ReadAloud ||= {});
  if (NS.AudioQueue) return;

  class AudioQueue {
    constructor() {
      this.ctx = null;
      this.gain = null;
      this.scheduledUntil = 0;
      this.playbackRate = 1.0;
      this.volume = 1.0;

      // Raw data, indexed by enqueue order. Never modified after push (except
      // the words' globalIdx is assigned once on first store).
      // [{ buffer, words: [{text, start, end, globalIdx}], sentenceIdx }]
      this._buffers = [];

      // Active scheduling. Rebuilt on speed change / sentence jump.
      // [{ source, startAt, duration, bufferIdx, offset }]
      this._segments = [];

      // Words currently visible to the active-word tick. Rebuilt alongside
      // _segments; words that have already played out are KEPT here so the
      // highlight history is preserved.
      this.alignment = [];

      this.globalIdxCounter = 0;
      this.onWordAdvance = null;
      this.onBuffering = null;
      this._rafHandle = null;
      this._totalAudioDuration = 0;
      this.endOfStream = false;
    }

    async start() {
      if (this.ctx) return;
      this.ctx = new (window.AudioContext || window.webkitAudioContext)();
      try { await this.ctx.resume(); } catch (_) {}
      console.log("[readaloud] AudioContext state=", this.ctx.state, "sampleRate=", this.ctx.sampleRate);
      this.gain = this.ctx.createGain();
      this.gain.gain.value = this.volume;
      this.gain.connect(this.ctx.destination);
      this.scheduledUntil = this.ctx.currentTime;
      this._tick();
    }

    /** Append a new sentence to the play queue. */
    enqueueSentence(float32Audio, sampleRate, words, sentenceIdx) {
      if (!this.ctx) return;
      const buffer = this.ctx.createBuffer(1, float32Audio.length, sampleRate);
      buffer.getChannelData(0).set(float32Audio);

      const stored = (words || []).map((w) => ({
        text: w.text,
        start: w.start,
        end: w.end,
        globalIdx: this.globalIdxCounter++,
      }));
      const bufferIdx = this._buffers.length;
      this._buffers.push({ buffer, words: stored, sentenceIdx });

      // Append-only schedule: pick up where the last segment ended.
      this._scheduleFromBuffer(bufferIdx, 0, this.scheduledUntil);
    }

    /** Schedule one buffer at `startAt`, starting playback from `offset`
     *  seconds into the buffer. Adds a segment + alignment entries for the
     *  words that fall after `offset`. */
    _scheduleFromBuffer(bufferIdx, offset, startAt) {
      const { buffer, words, sentenceIdx } = this._buffers[bufferIdx];
      const startAtClamped = Math.max(this.ctx.currentTime, startAt);

      const src = this.ctx.createBufferSource();
      src.buffer = buffer;
      src.playbackRate.value = this.playbackRate;
      src.connect(this.gain);
      src.start(startAtClamped, offset);

      const bufferRemaining = Math.max(0, buffer.duration - offset);
      const realDuration = bufferRemaining / this.playbackRate;

      this._segments.push({
        source: src,
        startAt: startAtClamped,
        duration: realDuration,
        bufferIdx,
        offset,
      });

      for (const w of words) {
        if (w.end <= offset) continue;
        const startInBuffer = Math.max(w.start, offset);
        this.alignment.push({
          absStart: startAtClamped + (startInBuffer - offset) / this.playbackRate,
          absEnd:   startAtClamped + (w.end - offset) / this.playbackRate,
          globalIdx: w.globalIdx,
          text: w.text,
          sentenceIdx,
        });
      }

      this.scheduledUntil = startAtClamped + realDuration;
      this._totalAudioDuration += realDuration;
    }

    setVolume(v) {
      this.volume = v;
      if (this.gain) this.gain.gain.value = v;
    }

    /** Change the playback rate. Already-played audio stays played; the audio
     *  currently playing and everything queued behind it is torn down and
     *  re-scheduled at the new rate, so the change is audibly immediate AND
     *  the displayed total time updates accordingly. */
    setSpeed(r) {
      if (!this.ctx) { this.playbackRate = r; return; }
      if (r === this.playbackRate) return;
      this._rescheduleFromNow(r, /* jumpBufferIdx */ null, /* jumpOffset */ 0);
    }

    /** Jump to the start of the buffer at index `bufferIdx`. */
    _jumpToBuffer(bufferIdx) {
      if (!this.ctx) return;
      bufferIdx = Math.max(0, Math.min(this._buffers.length - 1, bufferIdx));
      this._rescheduleFromNow(this.playbackRate, bufferIdx, 0);
    }

    /** Tear down currently-playing + future segments, optionally jump to a
     *  different buffer position, optionally change rate, then reschedule
     *  from `now`. Already-played alignment entries are preserved so the
     *  highlight history isn't lost. */
    _rescheduleFromNow(newRate, jumpBufferIdx, jumpOffset) {
      const now = this.ctx.currentTime;

      let curSegIdx = -1;
      let curBufferIdx;
      let curBufferOffset = 0;
      for (let i = 0; i < this._segments.length; i++) {
        const seg = this._segments[i];
        if (now >= seg.startAt + seg.duration) continue; // already done
        curSegIdx = i;
        if (now > seg.startAt) {
          const elapsedInSeg = now - seg.startAt;
          curBufferOffset = seg.offset + elapsedInSeg * this.playbackRate;
        } else {
          curBufferOffset = seg.offset;
        }
        curBufferIdx = seg.bufferIdx;
        break;
      }

      // Stop every segment that isn't already finished.
      for (let i = (curSegIdx >= 0 ? curSegIdx : 0); i < this._segments.length; i++) {
        const seg = this._segments[i];
        try { seg.source.stop(); } catch (_) {}
      }

      // Drop the torn-down portion. For the segment that's CURRENTLY playing,
      // only the unplayed portion comes off _totalAudioDuration — the
      // already-played time stays counted, so the user-visible total stays
      // "elapsed + remaining" rather than collapsing to just "remaining".
      const removed = curSegIdx >= 0 ? this._segments.splice(curSegIdx) : [];
      let unplayedRemoved = 0;
      for (let i = 0; i < removed.length; i++) {
        const seg = removed[i];
        const segEnd = seg.startAt + seg.duration;
        if (i === 0 && now > seg.startAt && now < segEnd) {
          unplayedRemoved += segEnd - now;
        } else {
          unplayedRemoved += seg.duration;
        }
      }
      this._totalAudioDuration -= unplayedRemoved;

      // Keep already-played alignment entries; drop the rest, they'll be
      // re-emitted by _scheduleFromBuffer with new times.
      this.alignment = this.alignment.filter((w) => w.absEnd < now);

      this.playbackRate = newRate;

      let startBufferIdx;
      let startOffset;
      if (jumpBufferIdx !== null) {
        startBufferIdx = jumpBufferIdx;
        startOffset = jumpOffset;
      } else if (curSegIdx >= 0) {
        startBufferIdx = curBufferIdx;
        startOffset = curBufferOffset;
      } else {
        // Nothing was playing AND no jump — just remember the new rate.
        return;
      }

      // Reschedule from that buffer onwards.
      let cursor = now;
      this.scheduledUntil = now;
      this._scheduleFromBuffer(startBufferIdx, startOffset, cursor);
      cursor = this.scheduledUntil;
      for (let i = startBufferIdx + 1; i < this._buffers.length; i++) {
        this._scheduleFromBuffer(i, 0, cursor);
        cursor = this.scheduledUntil;
      }
    }

    /** Jump to the previous sentence boundary.
     *  If we're > 0.5 s into the current sentence, jumps to *current* sentence's
     *  start (typical media-player semantics). Otherwise jumps to the prior
     *  sentence (clamped to 0). */
    prevSentence() {
      if (!this.ctx || this._buffers.length === 0) return;
      const now = this.ctx.currentTime;
      let cur = -1;
      for (let i = 0; i < this._segments.length; i++) {
        const seg = this._segments[i];
        if (now >= seg.startAt && now < seg.startAt + seg.duration) { cur = i; break; }
      }
      let targetBufferIdx;
      if (cur < 0) {
        targetBufferIdx = this._segments.length
          ? this._segments[this._segments.length - 1].bufferIdx
          : 0;
      } else {
        const seg = this._segments[cur];
        const elapsedInSeg = now - seg.startAt;
        if (elapsedInSeg > 0.5 || seg.bufferIdx === 0) {
          targetBufferIdx = seg.bufferIdx;
        } else {
          targetBufferIdx = seg.bufferIdx - 1;
        }
      }
      this._jumpToBuffer(targetBufferIdx);
    }

    /** Jump to the next sentence buffer (if any). */
    nextSentence() {
      if (!this.ctx || this._buffers.length === 0) return;
      const now = this.ctx.currentTime;
      let cur = -1;
      for (let i = 0; i < this._segments.length; i++) {
        const seg = this._segments[i];
        if (now >= seg.startAt && now < seg.startAt + seg.duration) { cur = i; break; }
      }
      if (cur < 0) return;
      const seg = this._segments[cur];
      const targetBufferIdx = Math.min(this._buffers.length - 1, seg.bufferIdx + 1);
      if (targetBufferIdx === seg.bufferIdx) return;
      this._jumpToBuffer(targetBufferIdx);
    }

    pause() { this.ctx?.suspend().catch(() => {}); }
    resume() { this.ctx?.resume().catch(() => {}); }

    stop() {
      if (this._rafHandle) cancelAnimationFrame(this._rafHandle);
      this._rafHandle = null;
      if (this.ctx) {
        try { this.ctx.close(); } catch (_) {}
        this.ctx = null;
        this.gain = null;
      }
      this.alignment = [];
      this.scheduledUntil = 0;
      this._totalAudioDuration = 0;
      this._buffers = [];
      this._segments = [];
      this.globalIdxCounter = 0;
      this.endOfStream = false;
    }

    markEndOfStream() { this.endOfStream = true; }

    isFinished() {
      if (!this.ctx) return false;
      return this.endOfStream && this.ctx.currentTime >= this.scheduledUntil;
    }

    currentTime() {
      if (!this.ctx) return 0;
      const now = this.ctx.currentTime;
      let elapsed = 0;
      for (const seg of this._segments) {
        if (now >= seg.startAt + seg.duration) {
          elapsed += seg.duration;
        } else if (now > seg.startAt) {
          elapsed += now - seg.startAt;
          break;
        } else {
          break;
        }
      }
      return elapsed;
    }

    isBuffering() {
      if (!this.ctx) return false;
      if (this.endOfStream) return false;
      return this.ctx.currentTime >= this.scheduledUntil - 0.05;
    }

    totalScheduledDuration() { return this._totalAudioDuration; }

    _tick() {
      if (!this.ctx) return;
      const now = this.ctx.currentTime;
      let activeIdx = -1;
      for (const w of this.alignment) {
        if (w.absStart <= now && now < w.absEnd) { activeIdx = w.globalIdx; break; }
      }
      this.onWordAdvance?.(activeIdx, this.alignment, now);
      this.onBuffering?.(this.isBuffering());
      this._rafHandle = requestAnimationFrame(() => this._tick());
    }
  }

  NS.AudioQueue = AudioQueue;
})();
