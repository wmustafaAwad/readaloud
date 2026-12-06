/**
 * Page-side stand-in for the AudioQueue. The real <audio> lives in the offscreen
 * document (extension origin) so a page's CSP (media-src) can't block it. This
 * proxy forwards commands through an injectable transport and reconstructs
 * currentTime locally from the host's sparse clock updates (via
 * ClockInterpolator), preserving the onWordAdvance(idx, alignment, pos) contract
 * that content.js depends on.
 *
 * Registers `window.__ReadAloud.AudioQueueProxy` (skipped if present). It has
 * the same public methods as AudioQueue (content/audio_queue.js) so the player
 * and content script can use either. Messages to the host are
 * {type: "ra-audio:<name>", sessionId, ...}; messages from the host are
 * accepted only when their sessionId equals the proxy's. The proxy keeps every
 * enqueued sentence so that, if the host clock has been silent for more than
 * 2500 ms when the user acts, the offscreen queue is rebuilt (reset without
 * autoplay, re-enqueue of all sentences, end-of-stream if set, and a seek back
 * to the last known buffer index if it was above 0).
 */
(function () {
  const NS = (window.__ReadAloud ||= {});
  if (NS.AudioQueueProxy) return;

  // If the host clock has been silent this long when the user acts, assume the
  // offscreen document was torn down (Chrome evicts the SW + offscreen doc
  // ~30s into an idle pause) and rebuild it. While the offscreen is alive it
  // emits a clock ~12 Hz, so this only trips after a real teardown; a live but
  // hidden-throttled clock (paused) still ticks well under this window.
  const CLOCK_STALE_MS = 2500;

  /**
   * Proxy for one read session's audio queue.
   * State: _t (transport), _sid (session id), _clock (ClockInterpolator),
   * _alignment (array of {mediaStart, mediaEnd, globalIdx, text}, media
   * seconds), _total (last total duration in seconds reported by the host),
   * _activeIdx (last active word index, -1 = none), _activeText (its text),
   * _phase (last phase string, "idle" initially), _rate and _volume (both 1
   * initially), endOfStream (boolean), callbacks onWordAdvance /
   * onAutoplayBlocked / onError (null until set), _raf (animation frame id or
   * null), _mp3Resolve (pending getMp3 resolver or null), _sentences (retained
   * enqueue payloads), _lastClockAt (ms epoch of the last host clock),
   * _lastBufferIdx (last buffer index reported by the host).
   */
  class AudioQueueProxy {
    /**
     * Create a proxy and subscribe to host messages.
     * @param {{send:(msg:object)=>void, onMessage:(cb:(msg:object)=>void)=>void}} transport
     *   Channel to the offscreen host: `send` posts a message, `onMessage`
     *   registers the single receive callback.
     * @param {string} sessionId Session id placed on every message.
     */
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

    /**
     * Send a message to the host as {type, sessionId, ...extra}.
     * @param {string} type Message type, e.g. "ra-audio:play".
     * @param {object} [extra] Additional fields.
     * @returns {void}
     */
    _send(type, extra) { this._t.send({ type, sessionId: this._sid, ...(extra || {}) }); }

    /**
     * Begin a session: forget retained sentences, reset the buffer index and
     * clock-liveness time, send "ra-audio:reset" carrying the current rate and
     * volume, and start the per-animation-frame highlight loop.
     * @returns {Promise<void>}
     */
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

    /**
     * Whether the offscreen document should be considered lost.
     * @returns {boolean} true only if at least one sentence has been enqueued
     *   and more than 2500 ms (strictly) have passed since the last host clock
     *   message (or since start / rehydrate).
     */
    _offscreenLost() {
      return this._sentences.length > 0 && (Date.now() - this._lastClockAt) > CLOCK_STALE_MS;
    }

    /**
     * Rebuild the evicted offscreen queue from the retained sentences and seek
     * back to where the user was, WITHOUT auto-playing. Called right before a
     * user command so the command lands on a live, populated queue. The reset
     * re-claims SW playback ownership synchronously, healing the clock relay.
     * Sends, in order: reset (rate, volume, wantPlaying: false), one enqueue
     * per retained sentence, end-of-stream (only if endOfStream is true), seek
     * (only if the last buffer index is greater than 0). Then marks the clock
     * as live now.
     * @returns {void}
     */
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

    /** Rehydrate the host queue if `_offscreenLost()` is true; otherwise do
     *  nothing. @returns {void} */
    _ensureLive() {
      if (this._offscreenLost()) this._rehydrate();
    }

    /**
     * Add one synthesized sentence: record its word alignment locally, keep
     * the payload for rebuilds, and forward it to the host.
     * Each word becomes an alignment entry with mediaStart/mediaEnd = the
     * host-reported total duration (`_total`, seconds, at the time of the call)
     * plus the word's start/end, and globalIdx = its position in the alignment
     * array. Missing/null `words` adds no entries.
     * @param {string} audioB64 Base64 of mono float32 PCM, forwarded unchanged.
     * @param {number} sampleRate Sample rate in Hz.
     * @param {Array<{text:string, start:number, end:number}>} [words] Word
     *   timings in seconds relative to the start of this sentence.
     * @param {number} idx Sentence index from the server.
     * @returns {void}
     */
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

    /** Set the playback speed multiplier (stored and sent as "ra-audio:setSpeed"
     *  with rate; rebuilds the host first if it was lost). No range check.
     *  @param {number} r Speed multiplier, e.g. 1.5. @returns {void} */
    setSpeed(r) { this._rate = r; this._ensureLive(); this._send("ra-audio:setSpeed", { rate: r }); }
    /** Set the volume (stored and sent as "ra-audio:setVolume"; rebuilds the
     *  host first if lost). No range check here. @param {number} v Volume,
     *  nominally 0 to 1. @returns {void} */
    setVolume(v) { this._volume = v; this._ensureLive(); this._send("ra-audio:setVolume", { volume: v }); }
    /** Pause playback ("ra-audio:pause"); rebuilds the host first if lost.
     *  @returns {void} */
    pause() { this._ensureLive(); this._send("ra-audio:pause"); }
    /** Resume playback ("ra-audio:play"); rebuilds the host first if lost.
     *  @returns {void} */
    resume() { this._ensureLive(); this._send("ra-audio:play"); }
    /** Ask the host to go to the previous sentence ("ra-audio:prev"); rebuilds
     *  the host first if lost. @returns {void} */
    prevSentence() { this._ensureLive(); this._send("ra-audio:prev"); }
    /** Ask the host to go to the next sentence ("ra-audio:next"); rebuilds the
     *  host first if lost. @returns {void} */
    nextSentence() { this._ensureLive(); this._send("ra-audio:next"); }
    /** Record that no more sentences will come (endOfStream = true) and send
     *  "ra-audio:end-of-stream". @returns {void} */
    markEndOfStream() { this.endOfStream = true; this._send("ra-audio:end-of-stream"); }
    /** Clear endOfStream and send "ra-audio:reopen-for-append" so more
     *  sentences can be added. @returns {void} */
    reopenForAppend() { this.endOfStream = false; this._send("ra-audio:reopen-for-append"); }
    /** Cancel the highlight loop and send "ra-audio:stop". Retained sentences
     *  and alignment are not cleared. @returns {void} */
    stop() {
      if (this._raf) cancelAnimationFrame(this._raf);
      this._raf = null;
      this._send("ra-audio:stop");
    }

    /** Interpolated playback position.
     *  @returns {number} Seconds of media across the whole read (see
     *  ClockInterpolator.position: frozen unless playing, capped at the total). */
    currentTime() { return this._clock.position(); }
    /** @returns {number} Last total duration reported by the host, in seconds
     *  (0 before any clock message). */
    totalScheduledDuration() { return this._total; }
    /** @returns {string} Last phase reported by the host ("idle" before any
     *  clock message). */
    playbackPhase() { return this._phase; }

    /**
     * Request the combined MP3 (encoded in the offscreen doc).
     * Rebuilds the host first if it was lost, then sends "ra-audio:get-mp3".
     * Only one request is tracked: a second call replaces the pending resolver
     * (the earlier promise then never resolves). There is no timeout.
     * @returns {Promise<{mp3B64: string}>} Resolves when the host sends
     *   "ra-audio:mp3"; mp3B64 is base64 text of the MP3 bytes.
     */
    getMp3() {
      return new Promise((resolve) => {
        this._mp3Resolve = (m) => { this._mp3Resolve = null; resolve({ mp3B64: m.mp3B64 }); };
        this._ensureLive(); // rebuild the evicted offscreen so it has samples to encode
        this._send("ra-audio:get-mp3");
      });
    }

    /**
     * Handle one message from the host. Ignored if falsy or its sessionId
     * differs from this proxy's. By type:
     * - "ra-audio:clock": stores total (if a number), feeds mediaPos / rate /
     *   phase / total into the interpolator, stores phase and activeIdx,
     *   stores activeText only if it is a string, records the arrival time,
     *   and stores bufferIdx only if it is a number;
     * - "ra-audio:autoplay-blocked": calls onAutoplayBlocked if set;
     * - "ra-audio:error": calls onError(message) if set;
     * - "ra-audio:mp3": resolves the pending getMp3 promise, if any;
     * - other types are ignored.
     * @param {object} m Host message.
     * @returns {void}
     */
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

    /** Run `_pump` on every animation frame until stop() is called.
     *  @returns {void} */
    _pumpLoop() {
      const tick = () => { this._pump(); this._raf = requestAnimationFrame(tick); };
      this._raf = requestAnimationFrame(tick);
    }

    /**
     * Drive the highlight from the interpolated clock + host's active idx.
     * The spoken word text rides along so the highlighter can verify/resync.
     * Calls onWordAdvance(activeIdx, alignment, positionSeconds, activeText)
     * if a callback is set (activeIdx is -1 when no word is active).
     * @returns {void}
     */
    _pump() {
      const pos = this._clock.position();
      this.onWordAdvance?.(this._activeIdx, this._alignment, pos, this._activeText);
    }
  }

  NS.AudioQueueProxy = AudioQueueProxy;
})();
