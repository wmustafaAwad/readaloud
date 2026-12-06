/**
 * Offscreen audio host. Runs the AudioQueue engine in the EXTENSION origin so a
 * page's CSP (media-src) cannot block our blob: WAV media. Commands arrive from
 * the service worker over a dedicated port (ordered, no broadcast); clock/phase
 * updates + acks go back over the same port. The SW relays to/from the owning
 * content tab.
 *
 * How the parts fit: `connect` opens the port "ra-audio-offscreen" (and
 * reconnects 200 ms after a disconnect); every incoming message goes to
 * `handleCmd`, which creates a queue on "ra-audio:reset" (`newQueue`) and
 * otherwise drives the current queue. While a queue exists, `startClock`
 * makes `emitClock` post a "ra-audio:clock" message every 80 ms (about 12 Hz).
 * All outgoing messages go through `post`, which tags them with the current
 * session id.
 *
 * Module state: queue (the NS.AudioQueue or null), sessionId (string or
 * null; commands with a different sessionId are ignored), port (or null),
 * clockTimer (interval id or null).
 *
 * Incoming command types: ra-audio:reset, :enqueue, :play, :pause, :prev,
 * :next, :seek, :setSpeed, :setVolume, :end-of-stream, :reopen-for-append,
 * :stop, :get-mp3. Outgoing: ra-audio:clock, :autoplay-blocked, :error, :mp3.
 * It also answers runtime message {type: "ra-offscreen:ping"} with {ok: true}.
 */
(function () {
  const NS = (window.__ReadAloud ||= {});

  /**
   * Encode bytes as a base64 string (in slices of 0x8000 bytes to avoid
   * call-stack limits).
   * @param {Uint8Array} u8 Bytes to encode; empty input gives "".
   * @returns {string} Standard base64 text with padding.
   */
  function bytesToBase64(u8) {
    // Chunked to avoid String.fromCharCode call-stack limits on large MP3s.
    let bin = "";
    const CH = 0x8000;
    for (let i = 0; i < u8.length; i += CH) {
      bin += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
    }
    return btoa(bin);
  }

  /**
   * Decode base64 text into 32-bit floats (native byte order of the platform).
   * @param {string} [b64] Base64 text; a falsy value (undefined, "") gives an
   *   empty array.
   * @returns {Float32Array} bytes/4 samples; trailing bytes that do not fill a
   *   whole float (length not a multiple of 4) are ignored.
   * @throws {DOMException} If b64 is not valid base64 (thrown by atob).
   */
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

  /**
   * Send a message to the service worker over the port.
   * The message is {type, sessionId, ...extra}. Does nothing if there is no
   * port; errors from posting are swallowed.
   * @param {string} type Message type, e.g. "ra-audio:clock".
   * @param {object} [extra] Additional fields merged into the message.
   * @returns {void}
   */
  function post(type, extra) {
    if (!port) return;
    try { port.postMessage({ type, sessionId, ...(extra || {}) }); } catch (_) {}
  }

  /**
   * Find the word being spoken at a media position, from the queue's alignment.
   * Computed here (not via the queue's rAF tick, which throttles in a hidden
   * document). The text lets the content side verify the highlighted DOM word
   * actually matches the word being spoken, and resync if it drifted.
   * A word matches when mediaStart <= pos < mediaEnd (start inclusive, end
   * exclusive); the first matching word in alignment order wins.
   * @param {number} pos Media position in seconds.
   * @returns {{idx:number, text:string}} The word's globalIdx and text ("" if
   *   it has none); {idx: -1, text: ""} if there is no queue or no word
   *   matches.
   */
  function activeWordAt(pos) {
    if (!queue) return { idx: -1, text: "" };
    for (const w of queue.alignment) {
      if (w.mediaStart <= pos && pos < w.mediaEnd) return { idx: w.globalIdx, text: w.text || "" };
    }
    return { idx: -1, text: "" };
  }

  /**
   * Post one "ra-audio:clock" message describing the playback state.
   * Fields: mediaPos (seconds), rate (speed multiplier), phase (string),
   * total (scheduled duration in seconds), activeIdx (global word index, -1 if
   * none), activeText, bufferIdx (index of the current sentence buffer).
   * No timestamp is included on purpose. Does nothing if there is no queue.
   * @returns {void}
   */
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

  /**
   * Start posting clock messages every 80 ms. No effect if already running.
   * @returns {void}
   */
  function startClock() {
    if (clockTimer) return;
    // ~12 Hz anchor; the content side interpolates between these to 60fps.
    clockTimer = setInterval(emitClock, 80);
  }
  /** Stop the clock interval; no effect if it is not running. @returns {void} */
  function stopClock() {
    if (clockTimer) { clearInterval(clockTimer); clockTimer = null; }
  }

  /** Stop the clock and the current queue (errors from stop are ignored) and
   *  drop the queue reference. The sessionId is left unchanged. @returns {void} */
  function teardownQueue() {
    stopClock();
    if (queue) { try { queue.stop(); } catch (_) {} }
    queue = null;
  }

  /**
   * Replace the current queue with a fresh NS.AudioQueue for a new session.
   * Tears down any old queue, stores the session id, forwards the queue's
   * autoplay-blocked event as "ra-audio:autoplay-blocked", and wraps
   * enqueueSentence so that, once per queue, a 5000 ms watchdog is armed: if
   * then some audio is scheduled (total duration > 0) but the playback
   * position is still at most 0.001 s, it posts "ra-audio:error" with message
   * "Audio could not be played on this page."
   * @param {string} sid Session id for the new read.
   * @returns {void}
   */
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

  /**
   * Execute one command received from the service worker.
   * Falsy messages are ignored. "ra-audio:reset" always applies: it creates a
   * new queue for msg.sessionId, applies msg.rate (speed) and msg.volume only
   * if they are numbers, sets the queue to not-wanting-playback when
   * msg.wantPlaying === false, starts the queue and clock, and posts a clock
   * message. Every other command is ignored unless a queue exists and
   * msg.sessionId equals the current session id. Then:
   * - enqueue: decodes msg.audioB64 (base64 float32) and enqueues it with
   *   msg.sampleRate (Hz), msg.words and msg.idx;
   * - play / pause / prev / next / setSpeed(msg.rate) / end-of-stream: apply to
   *   the queue and post a clock message; setVolume(msg.volume) and
   *   reopen-for-append apply without a clock message;
   * - seek: loads buffer msg.bufferIdx only if it is a number, then posts a
   *   clock message;
   * - stop: tears the queue down and clears the session id;
   * - get-mp3: encodes all queued audio to MP3 and posts "ra-audio:mp3" with
   *   mp3B64 (base64 string), or posts "ra-audio:error" with message
   *   "Download failed: <reason>" if anything throws;
   * - any other type: ignored.
   * @param {object} msg Command with a string `type` (see list above) and
   *   `sessionId`.
   * @returns {void}
   */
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

  /**
   * Open the port "ra-audio-offscreen" to the service worker and route its
   * messages to handleCmd. After a disconnect, clears the port and calls
   * itself again after 200 ms (repeating indefinitely).
   * @returns {void}
   */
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
