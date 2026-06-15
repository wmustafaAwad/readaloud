// Pure, DOM-free clock interpolator. The offscreen audio document sends sparse
// phase-tagged updates; this reconstructs a smooth currentTime locally so the
// highlighter can run at 60fps without per-frame cross-context messages.
//
// Position advances ONLY while playing; in any other phase it is frozen at the
// last reported mediaPos. Every update replaces the model wholesale, so a
// backward mediaPos (a prev/seek) snaps immediately rather than easing.
(function () {
  const NS = (window.__ReadAloud ||= {});
  if (NS.ClockInterpolator) return;

  // Only extrapolate this far past the last clock update. The host sends clocks
  // ~12 Hz, so a gap beyond this means the clock relay stalled (offscreen doc
  // closed / SW evicted) — freeze rather than run currentTime away to infinity.
  const STALE_S = 0.75;

  class ClockInterpolator {
    constructor() {
      this._mediaPos = 0;
      this._rate = 1;
      this._phase = "idle"; // idle | playing | buffering | paused | playback_done
      this._stamp = 0;      // wall-clock ms at which _mediaPos was true
      this._total = 0;      // last reported total media duration (the ceiling)
      this._now = () => performance.now();
    }

    /** Apply a ground-truth update from the audio host. */
    update({ mediaPos, rate, phase, stamp, total } = {}) {
      if (typeof mediaPos === "number") this._mediaPos = mediaPos;
      if (typeof rate === "number") this._rate = rate;
      if (typeof phase === "string") this._phase = phase;
      if (typeof total === "number") this._total = total;
      this._stamp = typeof stamp === "number" ? stamp : this._now();
    }

    get phase() { return this._phase; }

    /** Interpolated media position (seconds). Advances only while playing,
     *  is capped at the known total (never overshoots), and freezes if the
     *  host clock has gone stale (the relay died mid-playback). */
    position() {
      let pos = this._mediaPos;
      if (this._phase === "playing") {
        const elapsed = Math.min((this._now() - this._stamp) / 1000, STALE_S);
        pos = this._mediaPos + elapsed * this._rate;
      }
      if (this._total > 0 && pos > this._total) pos = this._total;
      return pos;
    }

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
