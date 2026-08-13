// Page-side stand-in for the AudioQueue. The real <audio> lives in the offscreen
// document (extension origin) so a page's CSP (media-src) can't block it. This
// proxy forwards commands through an injectable transport and reconstructs
// currentTime locally from the host's sparse clock updates (via
// ClockInterpolator), preserving the onWordAdvance(idx, alignment, pos) contract
// that content.js depends on.
(function () {
  const NS = (window.__ReadAloud ||= {});
  if (NS.AudioQueueProxy) return;

  // If the host clock has been silent this long when the user acts, assume the
  // offscreen document was torn down (Chrome evicts the SW + offscreen doc
  // ~30s into an idle pause) and rebuild it. While the offscreen is alive it
  // emits a clock ~12 Hz, so this only trips after a real teardown; a live but
  // hidden-throttled clock (paused) still ticks well under this window.
  const CLOCK_STALE_MS = 2500;

  class AudioQueueProxy {
    constructor(transport, sessionId) {
      this._t = transport;
      this._sid = sessionId;
      this._clock = new NS.ClockInterpolator();
      this._alignment = [];   // local copy for highlight lookup
      this._total = 0;        // last total reported by the host
      this._activeIdx = -1;   // last active word idx reported by the host
      this._activeText = "";  // last active word TEXT reported by the host (resync cross-check)
      this._phase = "idle";
      this._rate = 1;
      this._volume = 1;
      this.endOfStream = false;
      this.onWordAdvance = null;
      this.onAutoplayBlocked = null;
      this.onError = null;
      this._raf = null;
      this._mp3Resolve = null;
      // Durable record of the read so the offscreen (ephemeral) can be rebuilt
      // after Chrome evicts it: every enqueued sentence, the last live-clock
      // timestamp, and the buffer index we were on.
      this._sentences = [];
      // Seed with "now" so a freshly-built proxy isn't judged lost before the
      // first clock arrives (the offscreen emits one within ~80ms of reset).
      this._lastClockAt = Date.now();
      this._lastBufferIdx = 0;
      this._t.onMessage((m) => this._onHostMessage(m));
    }

    _send(type, extra) { this._t.send({ type, sessionId: this._sid, ...(extra || {}) }); }

    async start() {
      this._sentences = [];
      this._lastBufferIdx = 0;
      this._lastClockAt = Date.now();
      // Carry the initial rate/volume in the reset so the offscreen applies
      // them atomically on queue creation — order-independent, unlike separate
      // setSpeed/setVolume commands that may arrive before the queue exists.
      this._send("ra-audio:reset", { rate: this._rate, volume: this._volume });
      this._pumpLoop();
    }

    /** True once the host clock has gone silent long enough that the offscreen
     *  document was almost certainly evicted (idle pause). */
    _offscreenLost() {
      return this._sentences.length > 0 && (Date.now() - this._lastClockAt) > CLOCK_STALE_MS;
    }

    /** Rebuild the evicted offscreen queue from the retained sentences and seek
     *  back to where the user was, WITHOUT auto-playing. Called right before a
     *  user command so the command lands on a live, populated queue. The reset
     *  re-claims SW playback ownership synchronously, healing the clock relay. */
    _rehydrate() {
      this._send("ra-audio:reset", { rate: this._rate, volume: this._volume, wantPlaying: false });
      for (const s of this._sentences) {
        this._send("ra-audio:enqueue", s);
      }
      if (this.endOfStream) this._send("ra-audio:end-of-stream");
      if (this._lastBufferIdx > 0) this._send("ra-audio:seek", { bufferIdx: this._lastBufferIdx });
      // Suppress a second rehydrate for the command we're about to send, before
      // the rebuilt clock starts ticking again.
      this._lastClockAt = Date.now();
    }

    _ensureLive() {
      if (this._offscreenLost()) this._rehydrate();
    }

    enqueueSentence(audioB64, sampleRate, words, idx) {
      // Track alignment locally (media offsets) so the highlight lookup stays
      // local — no need to ship alignment back from the host.
      let offset = this._total;
      for (const w of (words || [])) {
        this._alignment.push({
          mediaStart: offset + w.start,
          mediaEnd: offset + w.end,
          globalIdx: this._alignment.length,
          text: w.text,
        });
      }
      // Forward the server's base64 audio string unchanged. A string clones
      // reliably across extension messaging (a large ArrayBuffer does not); the
      // offscreen host decodes it and mints the WAV blob in the extension origin.
      const payload = { audioB64, sampleRate, words, idx };
      this._sentences.push(payload); // retained so the offscreen can be rebuilt
      this._send("ra-audio:enqueue", payload);
    }

    setSpeed(r) { this._rate = r; this._ensureLive(); this._send("ra-audio:setSpeed", { rate: r }); }
    setVolume(v) { this._volume = v; this._ensureLive(); this._send("ra-audio:setVolume", { volume: v }); }
    pause() { this._ensureLive(); this._send("ra-audio:pause"); }
    resume() { this._ensureLive(); this._send("ra-audio:play"); }
    prevSentence() { this._ensureLive(); this._send("ra-audio:prev"); }
    nextSentence() { this._ensureLive(); this._send("ra-audio:next"); }
    markEndOfStream() { this.endOfStream = true; this._send("ra-audio:end-of-stream"); }
    reopenForAppend() { this.endOfStream = false; this._send("ra-audio:reopen-for-append"); }
    stop() {
      if (this._raf) cancelAnimationFrame(this._raf);
      this._raf = null;
      this._send("ra-audio:stop");
    }

    currentTime() { return this._clock.position(); }
    totalScheduledDuration() { return this._total; }
    playbackPhase() { return this._phase; }

    /** Request the combined MP3 (encoded in the offscreen doc).
     *  Returns Promise<{ mp3B64: string }>. */
    getMp3() {
      return new Promise((resolve) => {
        this._mp3Resolve = (m) => { this._mp3Resolve = null; resolve({ mp3B64: m.mp3B64 }); };
        this._ensureLive(); // rebuild the evicted offscreen so it has samples to encode
        this._send("ra-audio:get-mp3");
      });
    }

    _onHostMessage(m) {
      if (!m || m.sessionId !== this._sid) return; // drop stale-session messages
      if (m.type === "ra-audio:clock") {
        if (typeof m.total === "number") this._total = m.total;
        // Deliberately do NOT pass m.stamp: it is the OFFSCREEN document's
        // performance.now(), a DIFFERENT time origin than this page's. The
        // interpolator extrapolates with our performance.now(), so mixing the
        // two can yield a large-negative "elapsed" and freeze the displayed
        // time at 0:00 while playing (offscreen was created before this page).
        // Let the interpolator stamp locally on receipt instead.
        this._clock.update({ mediaPos: m.mediaPos, rate: m.rate, phase: m.phase, total: m.total });
        this._phase = m.phase;
        this._activeIdx = m.activeIdx;
        if (typeof m.activeText === "string") this._activeText = m.activeText;
        this._lastClockAt = Date.now(); // liveness signal for _offscreenLost()
        if (typeof m.bufferIdx === "number") this._lastBufferIdx = m.bufferIdx;
      } else if (m.type === "ra-audio:autoplay-blocked") {
        this.onAutoplayBlocked?.();
      } else if (m.type === "ra-audio:error") {
        this.onError?.(m.message);
      } else if (m.type === "ra-audio:mp3" && this._mp3Resolve) {
        this._mp3Resolve(m);
      }
    }

    _pumpLoop() {
      const tick = () => { this._pump(); this._raf = requestAnimationFrame(tick); };
      this._raf = requestAnimationFrame(tick);
    }

    /** Drive the highlight from the interpolated clock + host's active idx.
     *  The spoken word text rides along so the highlighter can verify/resync. */
    _pump() {
      const pos = this._clock.position();
      this.onWordAdvance?.(this._activeIdx, this._alignment, pos, this._activeText);
    }
  }

  NS.AudioQueueProxy = AudioQueueProxy;
})();
