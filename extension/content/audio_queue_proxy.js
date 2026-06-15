// Page-side stand-in for the AudioQueue. The real <audio> lives in the offscreen
// document (extension origin) so a page's CSP (media-src) can't block it. This
// proxy forwards commands through an injectable transport and reconstructs
// currentTime locally from the host's sparse clock updates (via
// ClockInterpolator), preserving the onWordAdvance(idx, alignment, pos) contract
// that content.js depends on.
(function () {
  const NS = (window.__ReadAloud ||= {});
  if (NS.AudioQueueProxy) return;

  class AudioQueueProxy {
    constructor(transport, sessionId) {
      this._t = transport;
      this._sid = sessionId;
      this._clock = new NS.ClockInterpolator();
      this._alignment = [];   // local copy for highlight lookup
      this._total = 0;        // last total reported by the host
      this._activeIdx = -1;   // last active word idx reported by the host
      this._phase = "idle";
      this._rate = 1;
      this._volume = 1;
      this.endOfStream = false;
      this.onWordAdvance = null;
      this.onAutoplayBlocked = null;
      this.onError = null;
      this._raf = null;
      this._mp3Resolve = null;
      this._t.onMessage((m) => this._onHostMessage(m));
    }

    _send(type, extra) { this._t.send({ type, sessionId: this._sid, ...(extra || {}) }); }

    async start() {
      // Carry the initial rate/volume in the reset so the offscreen applies
      // them atomically on queue creation — order-independent, unlike separate
      // setSpeed/setVolume commands that may arrive before the queue exists.
      this._send("ra-audio:reset", { rate: this._rate, volume: this._volume });
      this._pumpLoop();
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
      this._send("ra-audio:enqueue", { audioB64, sampleRate, words, idx });
    }

    setSpeed(r) { this._rate = r; this._send("ra-audio:setSpeed", { rate: r }); }
    setVolume(v) { this._volume = v; this._send("ra-audio:setVolume", { volume: v }); }
    pause() { this._send("ra-audio:pause"); }
    resume() { this._send("ra-audio:play"); }
    prevSentence() { this._send("ra-audio:prev"); }
    nextSentence() { this._send("ra-audio:next"); }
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
        this._send("ra-audio:get-mp3");
      });
    }

    _onHostMessage(m) {
      if (!m || m.sessionId !== this._sid) return; // drop stale-session messages
      if (m.type === "ra-audio:clock") {
        if (typeof m.total === "number") this._total = m.total;
        this._clock.update({ mediaPos: m.mediaPos, rate: m.rate, phase: m.phase, stamp: m.stamp, total: m.total });
        this._phase = m.phase;
        this._activeIdx = m.activeIdx;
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

    /** Drive the highlight from the interpolated clock + host's active idx. */
    _pump() {
      const pos = this._clock.position();
      this.onWordAdvance?.(this._activeIdx, this._alignment, pos);
    }
  }

  NS.AudioQueueProxy = AudioQueueProxy;
})();
