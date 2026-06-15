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

  class ClockInterpolator {
    constructor() {
      this._mediaPos = 0;
      this._rate = 1;
      this._phase = "idle"; // idle | playing | buffering | paused | playback_done
      this._stamp = 0;      // wall-clock ms at which _mediaPos was true
      this._now = () => performance.now();
    }

    /** Apply a ground-truth update from the audio host. */
    update({ mediaPos, rate, phase, stamp } = {}) {
      if (typeof mediaPos === "number") this._mediaPos = mediaPos;
      if (typeof rate === "number") this._rate = rate;
      if (typeof phase === "string") this._phase = phase;
      this._stamp = typeof stamp === "number" ? stamp : this._now();
    }

    get phase() { return this._phase; }

    /** Interpolated media position (seconds). Advances only while playing. */
    position() {
      if (this._phase !== "playing") return this._mediaPos;
      return this._mediaPos + ((this._now() - this._stamp) / 1000) * this._rate;
    }

    reset() {
      this._mediaPos = 0;
      this._rate = 1;
      this._phase = "idle";
      this._stamp = 0;
    }
  }

  NS.ClockInterpolator = ClockInterpolator;
})();
