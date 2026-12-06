/**
 * ClockInterpolator: smooth media-time estimate for the highlighter.
 * Pure and DOM-free. Registers `window.__ReadAloud.ClockInterpolator`
 * (registration is skipped if it already exists). See the class for details.
 *
 * The interpolator is pure and DOM-free. The offscreen audio document sends sparse
 * phase-tagged updates; this reconstructs a smooth currentTime locally so the
 * highlighter can run at 60fps without per-frame cross-context messages.
 *
 * Position advances ONLY while playing; in any other phase it is frozen at the
 * last reported mediaPos. Every update replaces the model wholesale, so a
 * backward mediaPos (a prev/seek) snaps immediately rather than easing.
 */
(function () {
  const NS = (window.__ReadAloud ||= {});
  if (NS.ClockInterpolator) return;

  // Only extrapolate this far past the last clock update. The host sends clocks
  // ~12 Hz, so a gap beyond this means the clock relay stalled (offscreen doc
  // closed / SW evicted) — freeze rather than run currentTime away to infinity.
  const STALE_S = 0.75;

  /**
   * Estimates the current media position (seconds) between sparse updates.
   * State: _mediaPos (seconds, last reported position), _rate (playback speed
   * multiplier, default 1), _phase (string: "idle" | "playing" | "buffering" |
   * "paused" | "playback_done"; default "idle"), _stamp (clock time in ms at
   * which _mediaPos was true), _total (known total duration in seconds; 0 =
   * unknown), _now (function returning milliseconds, performance.now()).
   */
  class ClockInterpolator {
    /** Create an interpolator in the reset state (position 0, rate 1, phase
     *  "idle", total 0). @returns {ClockInterpolator} */
    constructor() {
      this._mediaPos = 0;
      this._rate = 1;
      this._phase = "idle"; // idle | playing | buffering | paused | playback_done
      this._stamp = 0;      // wall-clock ms at which _mediaPos was true
      this._total = 0;      // last reported total media duration (the ceiling)
      this._now = () => performance.now();
    }

    /**
     * Apply a ground-truth update from the audio host.
     * Each field is applied only if it has the right type; others keep their
     * previous value. The timestamp is always replaced: by `stamp` if it is a
     * number, otherwise by the current time.
     * @param {object} [u] Update (default: empty object, which only refreshes the timestamp).
     * @param {number} [u.mediaPos] Position in seconds (may go backwards).
     * @param {number} [u.rate] Playback speed multiplier.
     * @param {string} [u.phase] Phase name (any string is stored).
     * @param {number} [u.stamp] Time in ms (same clock as performance.now()) at which mediaPos was true.
     * @param {number} [u.total] Total duration in seconds.
     * @returns {void}
     */
    update({ mediaPos, rate, phase, stamp, total } = {}) {
      if (typeof mediaPos === "number") this._mediaPos = mediaPos;
      if (typeof rate === "number") this._rate = rate;
      if (typeof phase === "string") this._phase = phase;
      if (typeof total === "number") this._total = total;
      this._stamp = typeof stamp === "number" ? stamp : this._now();
    }

    /** Current phase string ("idle" until an update sets another).
     *  @returns {string} */
    get phase() { return this._phase; }

    /**
     * Interpolated media position.
     * In phase "playing" the position is mediaPos + elapsed * rate, where
     * elapsed is the seconds since the stamp but at most 0.75 s (so it stops
     * advancing once the last update is older than 0.75 s). In any other
     * phase it equals the last mediaPos. If total is greater than 0, the
     * result never exceeds total (a result exactly equal to total is kept).
     * @returns {number} Position in seconds.
     */
    position() {
      let pos = this._mediaPos;
      if (this._phase === "playing") {
        const elapsed = Math.min((this._now() - this._stamp) / 1000, STALE_S);
        pos = this._mediaPos + elapsed * this._rate;
      }
      if (this._total > 0 && pos > this._total) pos = this._total;
      return pos;
    }

    /** Return to the initial state: position 0, rate 1, phase "idle", stamp 0,
     *  total 0. @returns {void} */
    reset() {
      this._mediaPos = 0;
      this._rate = 1;
      this._phase = "idle";
      this._stamp = 0;
      this._total = 0;
    }
  }

  NS.ClockInterpolator = ClockInterpolator;
})();
