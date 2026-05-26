// Web Audio playback queue. Schedules consecutive AudioBuffers seamlessly.

(function () {
  const NS = (window.__ReadAloud ||= {});
  if (NS.AudioQueue) return;

  class AudioQueue {
    constructor() {
      this.ctx = null;
      this.gain = null;
      this.scheduledUntil = 0;
      this.startWallTime = 0;
      this.playbackRate = 1.0;
      this.volume = 1.0;
      this.alignment = []; // {absStart, absEnd, globalIdx, text, sentenceIdx}
      this.globalIdxCounter = 0;
      this.onWordAdvance = null;
      this.onBuffering = null;
      this._rafHandle = null;
      this._totalAudioDuration = 0;
      this._segments = []; // [{ startAt, duration }] — for accurate elapsed-audio computation
      this.endOfStream = false;
    }

    /** Mark that no more buffers will be enqueued. Switches isBuffering() off
     * and makes isFinished() return true once the queued audio has played. */
    markEndOfStream() {
      this.endOfStream = true;
    }

    /** True iff endOfStream was signalled AND all scheduled audio has played. */
    isFinished() {
      if (!this.ctx) return false;
      return this.endOfStream && this.ctx.currentTime >= this.scheduledUntil;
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
      this.startWallTime = this.ctx.currentTime;
      this._tick();
    }

    enqueueSentence(float32Audio, sampleRate, words, sentenceIdx) {
      if (!this.ctx) return;
      const buffer = this.ctx.createBuffer(1, float32Audio.length, sampleRate);
      buffer.getChannelData(0).set(float32Audio);

      const startAt = Math.max(this.ctx.currentTime, this.scheduledUntil);
      const src = this.ctx.createBufferSource();
      src.buffer = buffer;
      src.playbackRate.value = this.playbackRate;
      src.connect(this.gain);
      src.start(startAt);

      const dur = buffer.duration / this.playbackRate;
      for (const w of words) {
        this.alignment.push({
          absStart: startAt + w.start / this.playbackRate,
          absEnd:   startAt + w.end   / this.playbackRate,
          globalIdx: this.globalIdxCounter++,
          text: w.text,
          sentenceIdx,
        });
      }
      this.scheduledUntil = startAt + dur;
      this._totalAudioDuration += dur;
      this._segments.push({ startAt, duration: dur });
    }

    setVolume(v) {
      this.volume = v;
      if (this.gain) this.gain.gain.value = v;
    }

    setSpeed(r) {
      // Applies to buffers scheduled after this call. Already-scheduled buffers
      // keep their original rate (live retiming would need AudioWorklet).
      this.playbackRate = r;
    }

    pause() {
      this.ctx?.suspend().catch(() => {});
    }

    resume() {
      this.ctx?.resume().catch(() => {});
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
      this._segments = [];
      this.globalIdxCounter = 0;
      this.endOfStream = false;
    }

    currentTime() {
      if (!this.ctx) return 0;
      // "Audio actually played so far" — sums each segment's contribution,
      // skipping pre-roll silence before the first segment and freezing during
      // gaps between segments (so the timer doesn't tick during buffering).
      const now = this.ctx.currentTime;
      let elapsed = 0;
      for (const seg of this._segments) {
        if (now >= seg.startAt + seg.duration) {
          elapsed += seg.duration;
        } else if (now > seg.startAt) {
          elapsed += now - seg.startAt;
          break;
        } else {
          break; // not started yet
        }
      }
      return elapsed;
    }

    isBuffering() {
      if (!this.ctx) return false;
      // Once the stream is closed we can never be "waiting for more" — anything
      // unscheduled past scheduledUntil is the end, not a stall.
      if (this.endOfStream) return false;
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
        if (w.absStart <= now && now < w.absEnd) {
          activeIdx = w.globalIdx;
          break;
        }
      }
      this.onWordAdvance?.(activeIdx, this.alignment, now);
      this.onBuffering?.(this.isBuffering());
      this._rafHandle = requestAnimationFrame(() => this._tick());
    }
  }

  NS.AudioQueue = AudioQueue;
})();
