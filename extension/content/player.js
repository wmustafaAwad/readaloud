// Shadow-DOM media player UI.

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

  class Player {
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

    unmount() {
      if (this.host?.parentNode) this.host.parentNode.removeChild(this.host);
      this.host = null;
      this.root = null;
    }

    setCurrentTime(s) {
      this.currentS = s;
      this._renderTime();
    }
    setTotalEstimate(s) {
      this.totalS = s;
      this._renderTime();
    }
    _renderTime() {
      if (!this.root) return;
      const text = `${fmtTime(this.currentS)} / ${fmtTime(this.totalS)}`;
      if (text === this._lastTimeText) return; // skip redundant per-frame writes
      this._lastTimeText = text;
      this.root.getElementById("time").textContent = text;
    }
    setWordCount(n) {
      if (!this.root) return;
      if (n === this._lastWords) return; // skip redundant per-frame writes
      this._lastWords = n;
      this.root.getElementById("words").textContent = `${n} words`;
    }
    /** Server-side phase: "loading_model" | "ready" | "generating" | "generation_done"
     *  (or "ready_click_play" — special UX state used when Chrome's autoplay
     *  policy blocked the initial play; surfaced as a server-phase hint so the
     *  user knows what to do). */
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

    /** Playback phase: "idle" | "playing" | "buffering" | "playback_done". */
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

    /** Show/hide the transient "resynching…" status (highlight index drift
     *  being auto-corrected). */
    setResyncing(on) {
      if (!this.root) return;
      const el = this.root.getElementById("resync");
      if (el) el.hidden = !on;
    }

    setError(msg) {
      if (!this.root) return;
      const e = this.root.getElementById("error-msg");
      if (!msg) { e.hidden = true; e.textContent = ""; return; }
      e.hidden = false;
      e.textContent = msg;
    }

    /** Replace the default play-button handler (used to integrate AudioContext.resume). */
    setPlayHandler(fn) {
      this._playClick = fn;
    }

    /** Toggle and return new state. Used by external play handlers. */
    togglePlaying() {
      this.playing = !this.playing;
      if (this.root) {
        this.root.getElementById("play").textContent = this.playing ? "⏸" : "⏵";
      }
      return this.playing;
    }

    /** Force player into paused visual state without firing onPlayPause. */
    setPaused(paused) {
      this.playing = !paused;
      if (this.root) {
        this.root.getElementById("play").textContent = this.playing ? "⏸" : "⏵";
      }
    }
  }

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
