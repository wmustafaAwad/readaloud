/**
 * Shadow-DOM media player UI.
 *
 * Registers `window.__ReadAloud.Player` (skipped if present). The module has a
 * constant HTML/CSS template (PLAYER_HTML), the `Player` class that mounts it
 * inside a shadow root attached to a host element appended to the document
 * element, and a private time formatter `fmtTime`. The player only displays
 * state and reports user actions through callbacks given in the constructor
 * options; it does not control audio itself.
 *
 * Bar controls (element ids): prev, play, next, restart, stop, download,
 * speed (select with 1, 1.25, 1.5, 1.75, 2, 2.25, 2.5), volBtn, vol (range
 * 0 to 1, step 0.05). Readouts: time, words, server-phase, playback-phase,
 * resync, error-msg.
 */

(function () {
  const NS = (window.__ReadAloud ||= {});
  if (NS.Player) return;

  const PLAYER_HTML = `
<style>
:host { all: initial; }
.bar {
  position: fixed; left: 0; right: 0;
  display: flex; gap: 12px; align-items: center;
  padding: 8px 16px; min-height: 40px;
  background: rgba(20,20,20,0.92); color: #f5f5f5;
  font: 13px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  z-index: 2147483647;
  box-shadow: 0 2px 12px rgba(0,0,0,0.3);
}
.bar.top    { top: 0; }
.bar.bottom { bottom: 0; }
button {
  background: transparent; color: #f5f5f5; border: 1px solid #555;
  border-radius: 4px; padding: 4px 10px; cursor: pointer;
  font: inherit;
  min-width: 32px;
}
button:hover { background: #333; }
.phases { flex: 1; display: flex; gap: 14px; align-items: center; opacity: 0.85; font-size: 12px; }
.phase { display: inline-flex; align-items: center; gap: 4px; }
.phase .lbl { opacity: 0.55; }
.phase--server .val { color: #80cbc4; }
.phase--playback .val { color: #fff176; }
.phase--playback.is-buffering .val { color: #ffc107; animation: ra-blink 1s steps(2) infinite; }
.phase--playback.is-done .val { color: #aed581; }
.phase--server.is-done .val { color: #aed581; }
.error-msg { color: #ff5252; opacity: 1; font-size: 12px; }
.resync { color: #ffb74d; font-size: 12px; animation: ra-blink 1s steps(2) infinite; }
@keyframes ra-blink { 50% { opacity: 0.3; } }
select {
  background: #222; color: #f5f5f5;
  border: 1px solid #555; border-radius: 4px;
  padding: 2px 6px; font: inherit;
}
input[type="range"] { accent-color: #4dd0e1; }
.muted { color: #aaa; }
/* Reserved, tabular-number readouts. The time/word counters update ~60fps
   during playback; if their box resized on each tick it would relayout the
   flex row and Chromium would dismiss the open speed <select> popup ("dropdown
   closes itself"). Fixed width + tabular digits keep the row geometry static. */
#time, #words { display: inline-block; white-space: nowrap; font-variant-numeric: tabular-nums; }
#time  { min-width: 96px; text-align: right; }
#words { min-width: 72px; }
</style>
<div class="bar top" id="bar">
  <button id="prev" title="Previous sentence">⏮</button>
  <button id="play" title="Play / Pause">⏸</button>
  <button id="next" title="Next sentence">⏭</button>
  <button id="restart" title="Restart from beginning">⟲</button>
  <button id="stop" title="Stop">⏹</button>
  <button id="download" title="Download MP3">⬇</button>
  <select id="speed" title="Speed">
    <option value="1">1×</option>
    <option value="1.25">1.25×</option>
    <option value="1.5">1.5×</option>
    <option value="1.75">1.75×</option>
    <option value="2">2×</option>
    <option value="2.25">2.25×</option>
    <option value="2.5">2.5×</option>
  </select>
  <button id="volBtn" title="Volume">🔊</button>
  <input id="vol" type="range" min="0" max="1" step="0.05" value="1" style="width:90px;">
  <span id="time">0:00 / 0:00</span>
  <span id="words" class="muted">0 words</span>
  <span class="phases">
    <span class="phase phase--server" id="server-phase"><span class="lbl">server:</span> <span class="val" id="server-phase-val">…</span></span>
    <span class="phase phase--playback" id="playback-phase"><span class="lbl">playback:</span> <span class="val" id="playback-phase-val">idle</span></span>
    <span class="resync" id="resync" hidden>⟳ resynching…</span>
    <span class="error-msg" id="error-msg" hidden></span>
  </span>
</div>
`;

  /**
   * The player bar.
   * State: opts (constructor options), host (the host div or null when not
   * mounted), root (the shadow root or null), playing (boolean, true
   * initially; drives the play/pause icon), currentS and totalS (seconds, 0
   * initially), and four "last written" caches (_lastTimeText, _lastWords,
   * _lastServerPhase, _lastPlaybackPhase, all null) used to skip repeated
   * identical DOM writes.
   */
  class Player {
    /**
     * @param {object} [opts] Options (default {}):
     * @param {"up"|"below"} [opts.placement] "below" puts the bar at the bottom
     *   of the viewport; any other value (or none) puts it at the top.
     * @param {number} [opts.initialSpeed] If not null/undefined, the speed
     *   dropdown is set to the option whose value is numerically closest (the
     *   first option wins a tie).
     * @param {number} [opts.initialVolume] If not null/undefined, the volume
     *   slider value is set to it (the browser clamps it to 0..1).
     * @param {(playing:boolean)=>void} [opts.onPlayPause] Called with the new
     *   playing state after the default play-button handler toggles it.
     * @param {()=>void} [opts.onStop] Stop clicked.
     * @param {(rate:number)=>void} [opts.onSpeed] Speed changed (parseFloat of the option).
     * @param {(volume:number)=>void} [opts.onVolume] Slider moved (parseFloat of its value).
     * @param {()=>void} [opts.onPrev] Previous clicked.
     * @param {()=>void} [opts.onNext] Next clicked.
     * @param {()=>void} [opts.onRestart] Restart clicked.
     * @param {()=>void} [opts.onDownload] Download clicked.
     * Missing callbacks are simply not called.
     */
    constructor(opts) {
      this.opts = opts || {};
      this.host = null;
      this.root = null;
      this.playing = true;
      this.currentS = 0;
      this.totalS = 0;
      // Last values actually written to the DOM. onWordAdvance calls the
      // setters every animation frame; we skip the write when the rendered
      // value is unchanged so the bar stays quiescent (see #time/#words CSS).
      this._lastTimeText = null;
      this._lastWords = null;
      this._lastServerPhase = null;
      this._lastPlaybackPhase = null;
    }

    /**
     * Build the bar and add it to the page.
     * Creates the host div (id "ra-player-host"), attaches an open shadow root
     * with the template, resets the write caches, appends the host to
     * document.documentElement, applies placement, initial speed and volume
     * (see constructor) and wires the buttons to the option callbacks. The
     * play button toggles `playing`, updates its icon (pause icon while
     * playing, play icon while paused) and calls onPlayPause(playing); its
     * handler can be replaced with setPlayHandler. Calling mount twice adds a
     * second host.
     * @returns {void}
     */
    mount() {
      this.host = document.createElement("div");
      this.host.id = "ra-player-host";
      this.host.style.cssText = "all: initial; position: static;";
      this.root = this.host.attachShadow({ mode: "open" });
      this.root.innerHTML = PLAYER_HTML;
      // Fresh DOM shows the template defaults; forget any prior dedupe cache so
      // the first real update is never skipped.
      this._lastTimeText = null;
      this._lastWords = null;
      this._lastServerPhase = null;
      this._lastPlaybackPhase = null;
      document.documentElement.appendChild(this.host);

      const bar = this.root.getElementById("bar");
      bar.classList.toggle("top", this.opts.placement !== "below");
      bar.classList.toggle("bottom", this.opts.placement === "below");

      // Reflect persisted speed/volume in the UI so the dropdown and slider
      // match what the audio queue is doing.
      if (this.opts.initialSpeed != null) {
        const sel = this.root.getElementById("speed");
        const target = String(this.opts.initialSpeed);
        // The dropdown only has fixed-step options; pick the closest.
        let best = sel.options[0];
        let bestDiff = Infinity;
        for (const opt of sel.options) {
          const d = Math.abs(parseFloat(opt.value) - this.opts.initialSpeed);
          if (d < bestDiff) { best = opt; bestDiff = d; }
        }
        sel.value = best.value;
      }
      if (this.opts.initialVolume != null) {
        const vol = this.root.getElementById("vol");
        vol.value = String(this.opts.initialVolume);
      }

      this._playClick = () => {
        this.playing = !this.playing;
        this.root.getElementById("play").textContent = this.playing ? "⏸" : "⏵";
        this.opts.onPlayPause?.(this.playing);
      };
      this.root.getElementById("play").addEventListener("click", () => this._playClick());
      this.root.getElementById("stop").addEventListener("click", () => this.opts.onStop?.());
      this.root.getElementById("speed").addEventListener("change", (e) =>
        this.opts.onSpeed?.(parseFloat(e.target.value))
      );
      this.root.getElementById("vol").addEventListener("input", (e) =>
        this.opts.onVolume?.(parseFloat(e.target.value))
      );
      this.root.getElementById("prev").addEventListener("click", () => this.opts.onPrev?.());
      this.root.getElementById("next").addEventListener("click", () => this.opts.onNext?.());
      this.root.getElementById("restart").addEventListener("click", () => this.opts.onRestart?.());
      this.root.getElementById("download").addEventListener("click", () => this.opts.onDownload?.());
    }

    /** Remove the host element from the page (if attached) and drop the host
     *  and root references. Safe to call when not mounted. @returns {void} */
    unmount() {
      if (this.host?.parentNode) this.host.parentNode.removeChild(this.host);
      this.host = null;
      this.root = null;
    }

    /** Set the elapsed time shown. @param {number} s Seconds (see fmtTime for
     *  how odd values are shown). @returns {void} */
    setCurrentTime(s) {
      this.currentS = s;
      this._renderTime();
    }
    /** Set the total time shown. @param {number} s Seconds (see fmtTime).
     *  @returns {void} */
    setTotalEstimate(s) {
      this.totalS = s;
      this._renderTime();
    }
    /** Write "<elapsed> / <total>" (fmtTime format) into the time readout;
     *  nothing if not mounted or if the text is unchanged since the last
     *  write. @returns {void} */
    _renderTime() {
      if (!this.root) return;
      const text = `${fmtTime(this.currentS)} / ${fmtTime(this.totalS)}`;
      if (text === this._lastTimeText) return; // skip redundant per-frame writes
      this._lastTimeText = text;
      this.root.getElementById("time").textContent = text;
    }
    /** Show "<n> words" in the word readout (always the plural "words", also
     *  for 1 or 0). Nothing if not mounted or n equals the last value written.
     *  @param {number} n Word count. @returns {void} */
    setWordCount(n) {
      if (!this.root) return;
      if (n === this._lastWords) return; // skip redundant per-frame writes
      this._lastWords = n;
      this.root.getElementById("words").textContent = `${n} words`;
    }
    /**
     * Show the server-side phase text.
     * Texts: "loading_model" -> "loading model…", "ready" -> "ready",
     * "generating" -> "generating…", "generation_done" -> "generation done",
     * "ready_click_play" -> "click ⏵ to start (autoplay blocked)"; any other
     * string is shown unchanged. The "is-done" style is on only for
     * "generation_done". Nothing happens if not mounted or the phase equals
     * the last one set. ("ready_click_play" is the state used when Chrome's
     * autoplay policy blocked the initial play.)
     * @param {string} phase Phase name.
     * @returns {void}
     */
    setServerPhase(phase) {
      if (!this.root) return;
      if (phase === this._lastServerPhase) return; // skip redundant writes
      this._lastServerPhase = phase;
      const root = this.root.getElementById("server-phase");
      const val = this.root.getElementById("server-phase-val");
      root.classList.toggle("is-done", phase === "generation_done");
      val.textContent =
        phase === "loading_model"     ? "loading model…" :
        phase === "ready"             ? "ready" :
        phase === "generating"        ? "generating…" :
        phase === "generation_done"   ? "generation done" :
        phase === "ready_click_play"  ? "click ⏵ to start (autoplay blocked)" :
        phase;
    }

    /**
     * Show the playback phase text.
     * Texts: "idle" -> "idle", "playing" -> "playing", "buffering" ->
     * "buffering…", "playback_done" -> "playback done"; any other string is
     * shown unchanged. The "is-buffering" style is on only for "buffering" and
     * "is-done" only for "playback_done". Nothing happens if not mounted or
     * the phase equals the last one set.
     * @param {string} phase Phase name.
     * @returns {void}
     */
    setPlaybackPhase(phase) {
      if (!this.root) return;
      if (phase === this._lastPlaybackPhase) return; // skip redundant writes
      this._lastPlaybackPhase = phase;
      const root = this.root.getElementById("playback-phase");
      const val = this.root.getElementById("playback-phase-val");
      root.classList.toggle("is-buffering", phase === "buffering");
      root.classList.toggle("is-done", phase === "playback_done");
      val.textContent =
        phase === "idle"          ? "idle" :
        phase === "playing"       ? "playing" :
        phase === "buffering"     ? "buffering…" :
        phase === "playback_done" ? "playback done" :
        phase;
    }

    /** Show or hide the transient "resynching…" status (highlight index drift
     *  being auto-corrected). Nothing if not mounted.
     *  @param {boolean} on true shows it, false hides it. @returns {void} */
    setResyncing(on) {
      if (!this.root) return;
      const el = this.root.getElementById("resync");
      if (el) el.hidden = !on;
    }

    /** Show an error text in the bar. A falsy msg (empty string, null,
     *  undefined) hides and clears it. Nothing if not mounted.
     *  @param {string|null|undefined} msg Message text. @returns {void} */
    setError(msg) {
      if (!this.root) return;
      const e = this.root.getElementById("error-msg");
      if (!msg) { e.hidden = true; e.textContent = ""; return; }
      e.hidden = false;
      e.textContent = msg;
    }

    /** Replace the default play-button handler (used to integrate AudioContext.resume).
     *  The new handler is called with no arguments on each click, and the
     *  default toggle/icon/onPlayPause logic no longer runs.
     *  @param {()=>void} fn New click handler. @returns {void} */
    setPlayHandler(fn) {
      this._playClick = fn;
    }

    /** Toggle and return new state. Used by external play handlers.
     *  Flips `playing` and updates the play icon (when mounted); does not call
     *  onPlayPause. @returns {boolean} The new value of `playing`. */
    togglePlaying() {
      this.playing = !this.playing;
      if (this.root) {
        this.root.getElementById("play").textContent = this.playing ? "⏸" : "⏵";
      }
      return this.playing;
    }

    /** Force player into paused visual state without firing onPlayPause.
     *  @param {boolean} paused true shows the play icon (paused), false the
     *  pause icon (playing). @returns {void} */
    setPaused(paused) {
      this.playing = !paused;
      if (this.root) {
        this.root.getElementById("play").textContent = this.playing ? "⏸" : "⏵";
      }
    }
  }

  /**
   * Format a duration as a clock string.
   * The value is floored to whole seconds; negative, NaN, undefined or null
   * input counts as 0. Formats: under 60 s -> "0:ss"; 60 s up to under one
   * hour -> "m:ss" (minutes not padded); one hour or more -> "h:mm:ss".
   * Examples: 0 -> "0:00", 59.9 -> "0:59", 65 -> "1:05", 3600 -> "1:00:00".
   * @param {number} s Duration in seconds.
   * @returns {string}
   */
  function fmtTime(s) {
    s = Math.max(0, Math.floor(s || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    const pad = (n) => String(n).padStart(2, "0");
    if (h > 0) return `${h}:${pad(m)}:${pad(sec)}`;
    if (m > 0) return `${m}:${pad(sec)}`;
    return `0:${pad(sec)}`;
  }

  NS.Player = Player;
})();
