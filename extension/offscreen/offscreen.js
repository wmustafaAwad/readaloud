// Offscreen audio host. Runs the AudioQueue engine in the EXTENSION origin so a
// page's CSP (media-src) cannot block our blob: WAV media. Commands arrive from
// the service worker over a dedicated port (ordered, no broadcast); clock/phase
// updates + acks go back over the same port. The SW relays to/from the owning
// content tab.
(function () {
  const NS = (window.__ReadAloud ||= {});

  function bytesToBase64(u8) {
    // Chunked to avoid String.fromCharCode call-stack limits on large MP3s.
    let bin = "";
    const CH = 0x8000;
    for (let i = 0; i < u8.length; i += CH) {
      bin += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
    }
    return btoa(bin);
  }

  function decodeBase64Float32(b64) {
    const bin = atob(b64 || "");
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Float32Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 4));
  }

  let queue = null;
  let sessionId = null;
  let port = null;
  let clockTimer = null;

  function post(type, extra) {
    if (!port) return;
    try { port.postMessage({ type, sessionId, ...(extra || {}) }); } catch (_) {}
  }

  // Active word (index + text) from the queue's alignment at a media position.
  // Computed here (not via the queue's rAF tick, which throttles in a hidden
  // document). The text lets the content side verify the highlighted DOM word
  // actually matches the word being spoken, and resync if it drifted.
  function activeWordAt(pos) {
    if (!queue) return { idx: -1, text: "" };
    for (const w of queue.alignment) {
      if (w.mediaStart <= pos && pos < w.mediaEnd) return { idx: w.globalIdx, text: w.text || "" };
    }
    return { idx: -1, text: "" };
  }

  function emitClock() {
    if (!queue) return;
    const pos = queue.currentTime();
    const active = activeWordAt(pos);
    post("ra-audio:clock", {
      mediaPos: pos,
      rate: queue.playbackRate,
      phase: queue.playbackPhase(),
      total: queue.totalScheduledDuration(),
      activeIdx: active.idx,
      activeText: active.text, // spoken word text — for the content-side resync cross-check
      bufferIdx: queue._currentBufferIdx, // so the proxy can seek back after a rebuild
      // NOTE: intentionally no timestamp. performance.now() here is in the
      // offscreen document's time origin, useless (and harmful) to the content
      // page's interpolator, which stamps clock arrivals with its own clock.
    });
  }

  function startClock() {
    if (clockTimer) return;
    // ~12 Hz anchor; the content side interpolates between these to 60fps.
    clockTimer = setInterval(emitClock, 80);
  }
  function stopClock() {
    if (clockTimer) { clearInterval(clockTimer); clockTimer = null; }
  }

  function teardownQueue() {
    stopClock();
    if (queue) { try { queue.stop(); } catch (_) {} }
    queue = null;
  }

  function newQueue(sid) {
    teardownQueue();
    sessionId = sid;
    queue = new NS.AudioQueue();
    queue.onAutoplayBlocked = () => post("ra-audio:autoplay-blocked");

    // Watchdog: if audio was scheduled but never advanced (undecodable on this
    // page, etc.), surface a clear error instead of a frozen "playing".
    let watchdogArmed = false;
    queue._armWatchdog = () => {
      if (watchdogArmed) return;
      watchdogArmed = true;
      setTimeout(() => {
        if (queue && queue.totalScheduledDuration() > 0 && queue.currentTime() <= 0.001) {
          post("ra-audio:error", { message: "Audio could not be played on this page." });
        }
      }, 5000);
    };
    const realEnqueue = queue.enqueueSentence.bind(queue);
    queue.enqueueSentence = (...a) => { realEnqueue(...a); queue._armWatchdog(); };
  }

  function handleCmd(msg) {
    if (!msg) return;
    const t = msg.type;
    if (t === "ra-audio:reset") {
      newQueue(msg.sessionId);
      // Apply initial rate/volume BEFORE starting so playback begins at the
      // user's chosen speed (fixes "starts at 1x despite UI showing 1.5x").
      if (typeof msg.rate === "number") queue.setSpeed(msg.rate);
      if (typeof msg.volume === "number") queue.setVolume(msg.volume);
      // A rehydrate (rebuild after the offscreen was evicted while idle) passes
      // wantPlaying:false so re-enqueuing the retained sentences doesn't blast
      // audio from sentence 0 — the proxy then seeks to where the user was and
      // re-issues their actual command (play / prev / next / download).
      if (msg.wantPlaying === false) queue._wantPlaying = false;
      queue.start();
      startClock();
      emitClock();
      return;
    }
    if (!queue || msg.sessionId !== sessionId) return; // stale-session: ignore
    switch (t) {
      case "ra-audio:enqueue": {
        const f32 = decodeBase64Float32(msg.audioB64);
        queue.enqueueSentence(f32, msg.sampleRate, msg.words, msg.idx);
        break;
      }
      case "ra-audio:play": queue.resume(); emitClock(); break;
      case "ra-audio:pause": queue.pause(); emitClock(); break;
      case "ra-audio:prev": queue.prevSentence(); emitClock(); break;
      case "ra-audio:next": queue.nextSentence(); emitClock(); break;
      case "ra-audio:seek":
        // Used by rehydrate to restore the buffer the user was on. _loadBuffer
        // guards its range and only plays if _wantPlaying (false during rebuild).
        if (typeof msg.bufferIdx === "number") queue._loadBuffer(msg.bufferIdx);
        emitClock();
        break;
      case "ra-audio:setSpeed": queue.setSpeed(msg.rate); emitClock(); break;
      case "ra-audio:setVolume": queue.setVolume(msg.volume); break;
      case "ra-audio:end-of-stream": queue.markEndOfStream(); emitClock(); break;
      case "ra-audio:reopen-for-append": queue.reopenForAppend(); break;
      case "ra-audio:stop": teardownQueue(); sessionId = null; break;
      case "ra-audio:get-mp3": {
        try {
          const { samples, sampleRate } = queue.getAllSamples();
          const mp3 = NS.encodeMp3(samples, sampleRate); // Uint8Array; lame.min.js + mp3.js loaded here
          // Return as base64 (a string clones reliably across messaging; a
          // large ArrayBuffer does not — same reason enqueue uses base64).
          post("ra-audio:mp3", { mp3B64: bytesToBase64(mp3) });
        } catch (e) {
          post("ra-audio:error", { message: "Download failed: " + (e && e.message ? e.message : e) });
        }
        break;
      }
      default: break;
    }
  }

  function connect() {
    port = chrome.runtime.connect({ name: "ra-audio-offscreen" });
    port.onMessage.addListener(handleCmd);
    port.onDisconnect.addListener(() => {
      port = null;
      // SW may have been evicted; reconnect so commands keep flowing.
      setTimeout(connect, 200);
    });
  }
  connect();

  // Readiness ping (used by the lifecycle test).
  chrome.runtime.onMessage.addListener((msg, _s, resp) => {
    if (msg && msg.type === "ra-offscreen:ping") { resp({ ok: true }); return true; }
    return false;
  });
})();
