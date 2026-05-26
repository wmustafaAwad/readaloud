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
.status { flex: 1; opacity: 0.85; }
.status.buffering { animation: ra-blink 1s steps(2) infinite; color: #ffc107; }
.status.error { color: #ff5252; opacity: 1; }
@keyframes ra-blink { 50% { opacity: 0.3; } }
select {
  background: #222; color: #f5f5f5;
  border: 1px solid #555; border-radius: 4px;
  padding: 2px 6px; font: inherit;
}
input[type="range"] { accent-color: #4dd0e1; }
.muted { color: #aaa; }
</style>
<div class="bar top" id="bar">
  <button id="prev" title="Previous sentence">⏮</button>
  <button id="play" title="Play / Pause">⏸</button>
  <button id="next" title="Next sentence">⏭</button>
  <button id="restart" title="Restart from beginning">⟲</button>
  <button id="stop" title="Stop">⏹</button>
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
  <span class="status" id="status">Ready</span>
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
    }

    mount() {
      this.host = document.createElement("div");
      this.host.id = "ra-player-host";
      this.host.style.cssText = "all: initial; position: static;";
      this.root = this.host.attachShadow({ mode: "open" });
      this.root.innerHTML = PLAYER_HTML;
      document.documentElement.appendChild(this.host);

      const bar = this.root.getElementById("bar");
      bar.classList.toggle("top", this.opts.placement !== "below");
      bar.classList.toggle("bottom", this.opts.placement === "below");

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
      this.root.getElementById("time").textContent =
        `${fmtTime(this.currentS)} / ${fmtTime(this.totalS)}`;
    }
    setWordCount(n) {
      if (this.root)
        this.root.getElementById("words").textContent = `${n} words`;
    }
    setBuffering(b) {
      if (!this.root) return;
      const st = this.root.getElementById("status");
      if (b) {
        st.classList.add("buffering");
        st.textContent = "Buffering…";
      } else if (st.classList.contains("buffering")) {
        st.classList.remove("buffering");
        st.textContent = "Playing";
      }
    }
    setModelStatus(phase) {
      if (!this.root) return;
      const st = this.root.getElementById("status");
      st.classList.remove("error", "buffering");
      st.textContent =
        phase === "model_loading"      ? "Loading model…" :
        phase === "model_ready"        ? "Ready" :
        phase === "ready_click_play"   ? "Click ⏵ to start (browser autoplay block)" :
        phase === "done"               ? "Done" : phase;
    }
    setError(msg) {
      if (!this.root) return;
      const st = this.root.getElementById("status");
      st.classList.add("error");
      st.textContent = msg;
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
