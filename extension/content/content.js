/**
 * Per-tab orchestrator (content script): receives "start" / "append" / "stop"
 * commands from the background worker or popup, captures the selection,
 * drives the highlighter + audio queue + player.
 *
 * Flow of a read: `start` mounts the Player, creates an AudioQueueProxy (audio
 * plays in the offscreen document through a transport made by
 * `makeAudioTransport`), a Highlighter and a StreamSequencer, finds the
 * selected text in the DOM (`captureSelectionRange`, using the selection stash
 * kept by `stashSelection`), wraps its words for highlighting, and opens an SSE
 * stream (`openStream`) to the TTS server through the service worker.
 * `handleEvent` turns server events into player status and sentences; each
 * sentence goes to the sequencer, which releases sentences in command order
 * to highlighter.reconcileWithServerWords + queue.enqueueSentence.
 * `append` adds a new block (a further selection) to the running read.
 * Every animation frame the queue calls the onWordAdvance callback, which
 * updates the highlight, time, word count and phase in the player.
 * `cleanup` tears everything down (also the Stop button and the "stop"
 * message).
 *
 * Module state: highlighter, queue, player, sequencer (all null when no read
 * is active), currentBlockIdx (0 for the first read, +1 per append),
 * audioTransport, streamPorts (live SSE ports), activeStreams (count of
 * streams still generating), settingsCached, wrappedCount (number of words
 * wrapped in the DOM for the whole read), lastStartArgs ({text, settings} of
 * the last start, used by Restart), lastSelectionRange / lastSelectionText
 * (last non-blank selection), firstSentenceSeen, and two debounce timers.
 *
 * Loading the script twice in one page has no effect (guarded by
 * window.__ReadAloud.contentLoaded). Also sets the attribute
 * data-readaloud-ready="1" on the document element and listens for the DOM
 * events "readaloud:test-start" (detail: {text, settings?, append?}) and
 * "readaloud:test-download".
 */

(function () {
  const NS = (window.__ReadAloud ||= {});
  if (NS.contentLoaded) return;
  NS.contentLoaded = true;

  let highlighter = null;
  let queue = null;
  let player = null;
  let sequencer = null;          // reorders concurrent append streams into command order
  let currentBlockIdx = 0;       // 0 = initial read; +1 per append

  // Transport to the offscreen audio host (audio plays there so a page's CSP
  // can't block our blob: media). Commands go via chrome.runtime to the SW,
  // which forwards them to the offscreen doc over a dedicated port; host clock
  // events come back as { from: "offscreen", ... } via chrome.tabs.sendMessage.
  let audioTransport = null;
  /**
   * Build the transport object used by AudioQueueProxy.
   * Registers one runtime-message listener that passes every message with
   * from === "offscreen" to all handlers added by onMessage (other messages are
   * ignored).
   * @returns {{send:(m:object)=>void, onMessage:(h:(msg:object)=>void)=>void}}
   *   `send` posts {raAudio: m} to the service worker and swallows errors;
   *   `onMessage` adds a handler.
   */
  function makeAudioTransport() {
    const handlers = [];
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg?.from === "offscreen") handlers.forEach((h) => h(msg));
    });
    return {
      send: (m) => { try { chrome.runtime.sendMessage({ raAudio: m }); } catch (_) {} },
      onMessage: (h) => handlers.push(h),
    };
  }
  const streamPorts = new Set(); // all live SSE ports (supports concurrent append streams)
  let activeStreams = 0;         // number of streams still generating
  let settingsCached = null;
  let wrappedCount = 0;
  let lastStartArgs = null; // for restart

  // Stash the last non-empty Range whenever the user finishes a selection.
  // Right-clicking on the page can drop the live Selection by the time our
  // "start" message arrives, so we use this stash as the source of truth.
  let lastSelectionRange = null;
  let lastSelectionText = "";
  /**
   * Remember the current selection if it is non-blank.
   * Does nothing if there is no selection, no range, or the selected text is
   * empty or only whitespace (the earlier stash is then kept). Otherwise stores
   * a clone of the first range and its text.
   * @returns {void}
   */
  function stashSelection() {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return;
    const text = sel.toString();
    if (!text.trim()) return;
    lastSelectionRange = sel.getRangeAt(0).cloneRange();
    lastSelectionText = text;
  }
  document.addEventListener("mouseup", stashSelection, true);
  document.addEventListener("keyup", stashSelection, true);
  // contextmenu fires BEFORE Chrome may clear the selection — capture again.
  document.addEventListener("contextmenu", stashSelection, true);

  /**
   * Find a DOM Range for the text the user selected, trying three sources in
   * order and returning the first that works.
   * 1. The stashed range, if its whitespace-normalized text equals the
   *    normalized wanted text and both its boundary containers are attached.
   * 2. The live selection under the same two conditions.
   * 3. A scan of document.body for the first occurrence of the normalized text
   *    (see findRangeForNormalizedText).
   * Comparison is exact and case-sensitive after normWS.
   * @param {string} selectionText Text to find (e.g. the context-menu
   *   selection); may contain any whitespace.
   * @returns {Range|null} A new Range (never the stored object itself), or
   *   null if all three fail. Logs progress to the console.
   */
  function captureSelectionRange(selectionText) {
    const want = normWS(selectionText);
    console.log("[readaloud] captureSelectionRange — want:", want.slice(0, 80));

    // 1) Try the stash (set on mouseup / keyup / contextmenu). Require an exact
    // normalized match AND that its nodes are still attached — on SPA sites
    // (X/Twitter) the tweet can re-render between the mouseup that stashed the
    // range and this call (e.g. when the toolbar popup steals focus),
    // detaching the stashed range's text nodes. A detached range still
    // stringifies fine but its rects are empty, so the highlight never paints.
    if (lastSelectionRange) {
      const stashed = normWS(lastSelectionText);
      console.log("[readaloud]   stash candidate:", stashed.slice(0, 80), "connected:", rangeConnected(lastSelectionRange));
      if (stashed === want && rangeConnected(lastSelectionRange)) {
        return lastSelectionRange.cloneRange();
      }
    } else {
      console.log("[readaloud]   no stashed range");
    }

    // 2) Try the live selection (also must be attached).
    const sel = window.getSelection();
    if (sel && sel.rangeCount) {
      const liveRange = sel.getRangeAt(0);
      const live = normWS(sel.toString());
      console.log("[readaloud]   live selection:", live.slice(0, 80), "connected:", rangeConnected(liveRange));
      if (live === want && rangeConnected(liveRange)) {
        return liveRange.cloneRange();
      }
    } else {
      console.log("[readaloud]   no live selection");
    }

    // 3) Scan the CURRENT document for a whitespace-normalized match. This
    // always yields attached, paintable nodes — the reliable fallback when the
    // stash/live range went stale after a re-render.
    const found = findRangeForNormalizedText(document.body, want);
    if (found) {
      console.log("[readaloud]   recovered via document scan");
      return found;
    }
    console.log("[readaloud]   all strategies failed");
    return null;
  }

  /**
   * A range is usable for highlighting only if both its boundary containers
   * are still attached to the live document.
   * @param {Range|null|undefined} range Range to test.
   * @returns {boolean} true only when range is truthy and both its start and
   *   end containers are connected; false for a falsy range or on any error.
   */
  function rangeConnected(range) {
    try {
      return !!range &&
        range.startContainer?.isConnected === true &&
        range.endContainer?.isConnected === true;
    } catch (_) {
      return false;
    }
  }

  /**
   * Normalize whitespace: every run of whitespace characters becomes one space
   * and leading/trailing whitespace is removed.
   * @param {string|null|undefined} s Text; null/undefined/"" give "".
   * @returns {string}
   */
  function normWS(s) {
    return (s || "").replace(/\s+/g, " ").trim();
  }

  /**
   * Search the text nodes under a root for a whitespace-normalized string and
   * return the matching DOM range.
   * All text nodes are concatenated with every whitespace run collapsed to a
   * single space and leading whitespace skipped; the first (lowest-index)
   * occurrence of the wanted string is located (case-sensitive) and mapped
   * back to real node offsets. An empty wanted string gives null.
   * @param {Node} root Node whose text descendants are searched (document.body).
   * @param {string} wantNormalized Already normalized text (see normWS).
   * @returns {Range|null} Range from the first matching character to the last,
   *   or null if there is no match.
   */
  function findRangeForNormalizedText(root, wantNormalized) {
    // Build a side-by-side map: for each character of the normalized concat,
    // remember (textNode, offset-in-that-node). Then we can locate the
    // wantNormalized substring inside the normalized concat and translate the
    // start/end positions back into real DOM offsets.
    const map = []; // [{ node, off }, ...] — one entry per char of normalized concat
    let combined = "";
    let lastWasSpace = true; // collapse leading whitespace
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
    let n;
    while ((n = walker.nextNode())) {
      const data = n.data;
      for (let i = 0; i < data.length; i++) {
        const c = data[i];
        if (/\s/.test(c)) {
          if (lastWasSpace) continue;
          combined += " ";
          map.push({ node: n, off: i });
          lastWasSpace = true;
        } else {
          combined += c;
          map.push({ node: n, off: i });
          lastWasSpace = false;
        }
      }
    }
    const idx = combined.indexOf(wantNormalized);
    if (idx === -1) return null;
    const startEntry = map[idx];
    const endEntry = map[idx + wantNormalized.length - 1];
    if (!startEntry || !endEntry) return null;
    const range = document.createRange();
    range.setStart(startEntry.node, startEntry.off);
    range.setEnd(endEntry.node, endEntry.off + 1);
    return range;
  }

  /**
   * Decode base64 text into native-endian 32-bit floats.
   * @param {string} b64 Base64 text.
   * @returns {Float32Array} bytes/4 samples.
   * @throws {DOMException} If b64 is not valid base64.
   */
  function decodeBase64Float32(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Float32Array(
      bytes.buffer,
      bytes.byteOffset,
      bytes.byteLength / 4
    );
  }

  /**
   * Begin a new read of `text`, replacing any read in progress.
   * Steps: cleanup of the previous read; remember the arguments for Restart;
   * create the AudioQueueProxy with a fresh session id, applying
   * settings.playback_speed and settings.playback_volume (a value that is not
   * a non-zero number becomes 1.0); mount the Player (placement from
   * settings.player_location, "loading model" server phase, "idle" playback
   * phase); create the Highlighter with settings.full_highlight and
   * settings.word_highlight; create the sequencer; locate the text in the DOM
   * and wrap its words (if no range is found the read is audio-only and
   * wrappedCount is 0); install the play handler and the queue callbacks; start
   * the queue; open the SSE stream (block 0) to `<server_url>/tts/stream`.
   * Player controls: play/pause toggles resume/pause; Stop calls cleanup;
   * speed changes are applied and saved as playback_speed; volume changes are
   * applied and saved (debounced) as playback_volume; prev/next move by
   * sentence; Restart runs start again with the remembered arguments;
   * Download calls downloadMp3.
   * onWordAdvance behaviour: highlights the active word; word count = number
   * of alignment words with mediaEnd < position that contain a letter or digit;
   * total time = exact generated duration once the stream has ended, else
   * generated duration plus an estimate for the unread words
   * (estimateRemainingSec).
   * @param {{text:string, settings:object}} args Text to read and a settings
   *   object (see DEFAULTS in ../defaults.js for the keys used).
   * @returns {Promise<void>} Rejects if a step throws (e.g. missing settings).
   */
  async function start({ text, settings }) {
    cleanup();
    settingsCached = settings;
    lastStartArgs = { text, settings };
    // Final-attempt stash in case content.js was injected after the user's
    // mouseup/contextmenu and so missed those events.
    stashSelection();

    // Mount the player FIRST so the user always sees feedback, even if the
    // selection range can't be located or the server is unreachable.
    // Audio plays in the offscreen document via this proxy; the page never
    // touches an <audio> element (page CSP can't block extension-origin media).
    audioTransport = audioTransport || makeAudioTransport();
    const sessionId = "ra-" + Date.now() + "-" + Math.floor(Math.random() * 1e6);
    queue = new NS.AudioQueueProxy(audioTransport, sessionId);
    // Apply persisted runtime preferences before the first audio loads.
    const initialSpeed  = Number(settings.playback_speed)  || 1.0;
    const initialVolume = Number(settings.playback_volume) || 1.0;
    queue.setSpeed(initialSpeed);
    queue.setVolume(initialVolume);

    player = new NS.Player({
      placement: settings.player_location,
      initialSpeed,
      initialVolume,
      onPlayPause: (playing) => (playing ? queue?.resume() : queue?.pause()),
      onStop: () => cleanup(),
      onSpeed:  (r) => { queue?.setSpeed(r);  persistSetting("playback_speed", r); },
      onVolume: (v) => { queue?.setVolume(v); persistVolume(v); },
      onPrev:    () => queue?.prevSentence(),
      onNext:    () => queue?.nextSentence(),
      onRestart: () => {
        const args = lastStartArgs;
        if (args) start(args).catch((e) => console.error("readaloud restart failed", e));
      },
      onDownload: () => downloadMp3(),
    });
    player.mount();
    player.setServerPhase("loading_model");
    player.setPlaybackPhase("idle");

    highlighter = new NS.Highlighter();
    highlighter.setStyles(settings.full_highlight, settings.word_highlight);

    // The sequencer releases sentences to the highlighter + audio queue in
    // strict command order even though append streams generate concurrently.
    // Doing reconcile + enqueue together here, from the sequencer's single
    // cursor, keeps the two word counters locked (no highlight/audio desync).
    currentBlockIdx = 0;
    sequencer = new NS.StreamSequencer((payload) => {
      highlighter?.reconcileWithServerWords(payload.words || []);
      queue?.enqueueSentence(payload.audioB64, payload.sampleRate, payload.words, payload.idx);
    });

    const range = captureSelectionRange(text);
    if (range) {
      wrappedCount = highlighter.wrapRange(range);
    } else {
      // No locatable DOM range — e.g. a PDF (Chrome's built-in viewer renders
      // text via an out-of-process plugin, so there's nothing in the DOM to
      // highlight) or a selection that was cleared. Read aloud anyway, audio
      // only; word highlighting is simply unavailable here.
      wrappedCount = 0;
      console.log("[readaloud] no DOM range for selection — audio-only (no highlight)");
    }

    // The play button always toggles between pause and resume. The user's
    // click satisfies any pending autoplay policy automatically.
    player.setPlayHandler(() => {
      const playing = player.togglePlaying();
      if (playing) queue?.resume();
      else queue?.pause();
    });

    let lastPlaybackPhase = null;
    queue.onWordAdvance = (idx, alignment, mediaPos, spokenText) => {
      const hl = highlighter?.setActive(idx, spokenText);
      if (hl?.mode === "resync") {
        // The audio's word index pointed at the wrong DOM word (index drift).
        // Log the full picture for debugging and flag the transient status.
        console.warn(
          "[readaloud] highlight resync:",
          JSON.stringify({
            audioIdx: idx,
            spoken: hl.spokenText,
            expectedDomText: hl.expectedText,
            expectedPos: hl.expectedPos,
            correctedPos: hl.pos,
            correctedText: hl.text,
            delta: hl.delta,
            anchor: hl.anchor,
            mediaPos: Number(mediaPos?.toFixed?.(2) ?? mediaPos),
          })
        );
        flagResyncing();
      }
      player?.setCurrentTime(queue.currentTime());
      // Word counter and remaining-time math ignore punctuation tokens: the
      // alignment now includes symbols/periods that Kokoro speaks briefly
      // (so the highlight tracks them), but the user-visible "X words" should
      // count real words.
      const isAlpha = (w) => /[\p{L}\p{N}]/u.test(w.text || "");
      const spoken = alignment.filter((w) => w.mediaEnd < mediaPos && isAlpha(w)).length;
      player?.setWordCount(spoken);

      if (queue.endOfStream) {
        // Server is done generating — total is exactly the sum of generated
        // buffer durations, no estimate.
        player?.setTotalEstimate(queue.totalScheduledDuration());
      } else {
        const alphaAlignment = alignment.filter(isAlpha);
        const wordsLeft = Math.max(0, wrappedCount - alphaAlignment.length);
        const observedWpm = computeObservedWpm(alphaAlignment, mediaPos);
        const estLeftS = estimateRemainingSec(wordsLeft, observedWpm);
        player?.setTotalEstimate(queue.totalScheduledDuration() + estLeftS);
      }

      // Mirror the queue's current playback phase into the player.
      const pp = queue.playbackPhase();
      if (pp !== lastPlaybackPhase) {
        lastPlaybackPhase = pp;
        player?.setPlaybackPhase(pp);
      }
    };

    queue.onAutoplayBlocked = () => {
      // The user's right-click → menu gesture didn't carry far enough to
      // satisfy Chrome's autoplay policy. Flip the player into a
      // "click ⏵ to start" state.
      player.setPaused(true);
      player.setServerPhase("ready_click_play");
    };

    queue.onError = (message) => {
      // The offscreen host reported that audio could not be played (e.g. an
      // undecodable buffer). Surface it clearly instead of a frozen "playing".
      player?.setError(message || "Audio could not be played.");
      player?.setPlaybackPhase("idle");
    };

    await queue.start();

    // Delegate the SSE fetch to the background service worker so it runs in the
    // extension's own origin. This keeps PNA happy on HTTPS pages and uses the
    // extension's host_permissions instead of the page's. Block 0 = initial read.
    openStream(`${settings.server_url}/tts/stream`, buildBody(text, settings), 0);
  }

  /**
   * Build the JSON request body for the TTS server.
   * @param {string} text Text to speak.
   * @param {object} settings Uses voice, model, sentence_delimiter,
   *   max_sentence_word_count and num_initial_sentences.
   * @returns {string} JSON text with keys text, voice, model,
   *   sentence_delimiter, max_sentence_word_count, num_initial_sentences
   *   (undefined settings are left out by JSON.stringify).
   */
  function buildBody(text, settings) {
    return JSON.stringify({
      text,
      voice: settings.voice,
      model: settings.model,
      sentence_delimiter: settings.sentence_delimiter,
      max_sentence_word_count: settings.max_sentence_word_count,
      num_initial_sentences: settings.num_initial_sentences,
    });
  }

  /**
   * "Append ReadAloud": add the newly selected text to the active read on this
   * tab — continuing media position, word indices, highlighting and player
   * state. If nothing is playing yet, behaves exactly like start().
   * For an append: takes the next block index, wraps the new selection's words
   * after the earlier ones (wrappedCount grows by the number wrapped; if no
   * range is found the block is audio-only), reopens the queue, shows server
   * phase "generating", and opens a new SSE stream for the block.
   * @param {{text:string, settings:object}} args Text and settings, as for start.
   * @returns {Promise<void>}
   */
  async function append({ text, settings }) {
    if (!queue || !player) {
      return start({ text, settings });
    }
    stashSelection();
    // This append is the next command block. Its DOM words are wrapped now (in
    // command order, after the previous block's), and its stream is opened
    // immediately so generation overlaps the in-flight block — but the
    // sequencer holds this block's sentences back until the earlier block(s)
    // are fully released, so playback + highlight stay in command order.
    const blockIdx = ++currentBlockIdx;
    const range = captureSelectionRange(text);
    if (range) {
      // Continue the highlighter's wordList numbering for the new block.
      wrappedCount += highlighter.appendRange(range);
    } else {
      console.log("[readaloud] append: no DOM range — audio-only (no highlight)");
    }
    // Re-open the queue (clears endOfStream; arms auto-resume) and show the new
    // block's generation lifecycle.
    firstSentenceSeen = false;
    queue.reopenForAppend();
    player.setServerPhase("generating");
    player.setPlaybackPhase(queue.playbackPhase());
    openStream(`${settings.server_url}/tts/stream`, buildBody(text, settings), blockIdx);
  }

  /**
   * Download everything generated so far as an MP3 file.
   * Does nothing if no read is active. Asks the queue for the MP3 (base64),
   * and saves it through a temporary link named "readaloud-<ms timestamp>.mp3"
   * (MIME audio/mpeg); the blob URL is revoked after 10 s. An empty result
   * shows "Nothing to download yet." in the player; any thrown error shows
   * "Download failed: <message>".
   * @returns {Promise<void>} Never rejects.
   */
  async function downloadMp3() {
    if (!queue) return;
    try {
      // The PCM lives in the offscreen host; it encodes the MP3 there (where
      // lamejs is loaded) and returns it as base64. The MP3 download is a
      // navigation, not a media load, so page CSP doesn't block it.
      const { mp3B64 } = await queue.getMp3();
      if (!mp3B64) { player?.setError("Nothing to download yet."); return; }
      const bin = atob(mp3B64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      if (bytes.length === 0) { player?.setError("Nothing to download yet."); return; }
      const blob = new Blob([bytes], { type: "audio/mpeg" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `readaloud-${Date.now()}.mp3`;
      document.documentElement.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    } catch (e) {
      console.error("readaloud download failed", e);
      player?.setError("Download failed: " + (e?.message || e));
    }
  }

  // Robust SSE-port open with ack-based retry. MV3 terminates the background
  // service worker after ~30 s idle; a connect + first postMessage to a
  // dormant SW can race its startup and the start message gets dropped — the
  // symptom is a player stuck on "loading model" until the page is refreshed.
  // We retry the connection if neither an ack nor any event arrives quickly.
  const MAX_STREAM_ATTEMPTS = 4;

  /**
   * Open one SSE stream for a block through the service worker (port
   * "readaloud-stream") and feed its events into the read.
   * Each call opens an independent SSE stream (its own port + ack-retry). We
   * track active streams in a set so an "Append ReadAloud" can run a second
   * stream concurrently with the first without tearing it down — end-of-stream
   * is only declared once the LAST active stream has finished.
   * Rules: a connection attempt is retried (at most 4 attempts in total,
   * MAX_STREAM_ATTEMPTS) if neither an ack nor any event arrives within
   * 2500 ms, or if the port disconnects before any ack or event; after the
   * 4th failed attempt the player shows "Could not reach the background
   * service. Try again." and the stream finishes. A message {kind: "sse"}
   * with event "done", {kind: "error"} (also shown in the player) or
   * {kind: "end"}, or a disconnect after contact, finishes the stream. Other
   * sse events go to handleEvent. Finishing happens once per stream: it ends
   * the block in the sequencer and, if no other stream is active and the
   * sequencer has no buffered sentences, marks end of stream on the queue,
   * sets the total time to the generated duration and the server phase to
   * "generation_done".
   * @param {string} url Full URL of the TTS stream endpoint.
   * @param {string} body JSON request body (see buildBody).
   * @param {number} blockIdx Block index, 0 for the first read, then 1, 2, ...
   *   per append.
   * @returns {void}
   */
  function openStream(url, body, blockIdx) {
    activeStreams += 1;
    let finished = false;
    let attempt = 0;
    let port = null;
    // Per-stream sentence counter — server sentence idx resets to 0 per stream,
    // so we number within-block ourselves and tag each sentence (block, within)
    // for the sequencer.
    const ctx = { blockIdx, within: 0 };

    /** End this stream once (repeat calls do nothing): drop its port,
     *  decrement the active count (not below 0), end the block in the
     *  sequencer, and declare global end-of-stream when it was the last one
     *  and nothing is buffered. @returns {void} */
    const finishStream = () => {
      if (finished) return;
      finished = true;
      if (port) streamPorts.delete(port);
      activeStreams = Math.max(0, activeStreams - 1);
      // Signal block termination for ANY reason (done / error / disconnect /
      // ack-timeout). This is the sequencer's gate signal: a block that ends
      // abnormally must release whatever it produced and unblock later blocks
      // rather than pinning them forever.
      sequencer?.endBlock(blockIdx);
      // Declare global end-of-stream only when every stream has finished AND the
      // sequencer has drained — otherwise the player would report "done" while
      // buffered (reordered) sentences are still waiting to be enqueued.
      if (activeStreams === 0 && (sequencer ? sequencer.drained : true)) {
        queue?.markEndOfStream();
        if (queue) player?.setTotalEstimate(queue.totalScheduledDuration());
        player?.setServerPhase("generation_done");
      }
    };

    /** One connection attempt: increments the attempt counter, opens the port,
     *  wires message and disconnect handlers, posts {cmd: "start", url, body}
     *  and arms the 2500 ms ack timer (see openStream for the rules).
     *  @returns {void} */
    const connect = () => {
      attempt += 1;
      let acked = false;
      let gotEvent = false;
      let ackTimer = null;

      port = chrome.runtime.connect({ name: "readaloud-stream" });
      streamPorts.add(port);

      port.onMessage.addListener((msg) => {
        if (msg?.kind === "ack") { acked = true; clearTimeout(ackTimer); return; }
        gotEvent = true;
        clearTimeout(ackTimer);
        if (msg?.kind === "sse") {
          if (msg.event === "done") finishStream();
          else handleEvent({ event: msg.event, data: msg.data }, ctx);
        } else if (msg?.kind === "error") {
          player?.setError(msg.message);
          finishStream();
        } else if (msg?.kind === "end") {
          finishStream();
        }
      });

      port.onDisconnect.addListener(() => {
        const thisPort = port;
        if (!acked && !gotEvent && attempt < MAX_STREAM_ATTEMPTS) {
          streamPorts.delete(thisPort);
          connect(); // SW died before first contact — reconnect.
        } else {
          finishStream();
        }
      });

      port.postMessage({ cmd: "start", url, body });

      clearTimeout(ackTimer);
      ackTimer = setTimeout(() => {
        if (acked || gotEvent) return;
        if (attempt < MAX_STREAM_ATTEMPTS) {
          try { port.disconnect(); } catch (_) {}
          streamPorts.delete(port);
          connect();
        } else {
          player?.setError("Could not reach the background service. Try again.");
          finishStream();
        }
      }, 2500);
    };

    connect();
  }

  let firstSentenceSeen = false;

  /**
   * Handle one parsed SSE event from the server.
   * - "status": while no sentence has been seen yet in the current block,
   *   phase "model_loading" sets server phase "loading_model" and
   *   "model_ready" sets "ready"; after the first sentence, status events are
   *   ignored.
   * - "sentence": sets server phase "generating" and gives the sequencer
   *   {audioB64: data.audio_b64, sampleRate: data.sample_rate, words:
   *   data.words or [], idx: data.idx} at position (ctx.blockIdx, ctx.within),
   *   then increments ctx.within.
   * - "error": shows data.message in the player, or "Unknown server error" if
   *   there is none.
   * - any other event: ignored.
   * @param {{event:string, data:any}} ev Event name and parsed payload (an
   *   object; "error" tolerates null data, the other handled events expect an
   *   object).
   * @param {{blockIdx:number, within:number}} ctx Per-stream counters; `within`
   *   is modified.
   * @returns {void}
   */
  function handleEvent({ event, data }, ctx) {
    console.log("[readaloud] SSE event:", event, data?.idx ?? data?.phase ?? "", "block", ctx?.blockIdx);
    if (event === "status") {
      // Only drive loading/ready before the first sentence of the CURRENT
      // block; mid-thread appends keep the phase on "generating".
      if (!firstSentenceSeen) {
        if (data.phase === "model_loading") player?.setServerPhase("loading_model");
        else if (data.phase === "model_ready") player?.setServerPhase("ready");
      }
    } else if (event === "sentence") {
      console.log("[readaloud]   sentence words=", data.words?.length, "b64len=", (data.audio_b64 || "").length);
      firstSentenceSeen = true;
      player?.setServerPhase("generating");
      // Hand the sentence to the sequencer, tagged with its (block, within)
      // position. The sequencer releases it — reconcile + enqueue together —
      // only when it's this sentence's turn in command order. The audio stays
      // as the server's base64 string (NOT decoded here): it travels to the
      // offscreen host as a string — which clones reliably over extension
      // messaging, unlike a large ArrayBuffer — and is decoded there.
      sequencer?.addSentence(ctx.blockIdx, ctx.within++, {
        audioB64: data.audio_b64,
        sampleRate: data.sample_rate,
        words: data.words || [],
        idx: data.idx,
      });
    } else if (event === "error") {
      player?.setError(data?.message || "Unknown server error");
    }
  }

  /**
   * Estimate the speaking speed so far in words per minute.
   * Counts the alignment entries with mediaEnd strictly less than mediaPos.
   * If there are fewer than 2, returns 183. Otherwise elapsed minutes = (last
   * counted mediaEnd - first counted mediaStart) / 60, and the result is count
   * / elapsed minutes; if elapsed is not greater than 0 the result is 183.
   * @param {Array<{mediaStart:number, mediaEnd:number}>} alignment Words in
   *   order, times in seconds.
   * @param {number} mediaPos Current position in seconds.
   * @returns {number} Words per minute (183 is the default).
   */
  function computeObservedWpm(alignment, mediaPos) {
    const spoken = alignment.filter((w) => w.mediaEnd < mediaPos);
    if (spoken.length < 2) return 183;
    const elapsedMin =
      (spoken[spoken.length - 1].mediaEnd - spoken[0].mediaStart) / 60;
    return elapsedMin > 0 ? spoken.length / elapsedMin : 183;
  }

  /**
   * Estimate the seconds needed to speak the remaining words, averaging a
   * fixed 183 words per minute with the observed speed.
   * Formula: (wordsLeft / 183 * 60 + wordsLeft / max(1, observedWpm) * 60) / 2.
   * @param {number} wordsLeft Words not yet generated (>= 0).
   * @param {number} observedWpm Observed words per minute; values below 1 are
   *   treated as 1.
   * @returns {number} Seconds; 0 when wordsLeft is 0.
   */
  function estimateRemainingSec(wordsLeft, observedWpm) {
    const baseline = 183;
    return (
      ((wordsLeft / baseline) * 60) / 2 +
      ((wordsLeft / Math.max(1, observedWpm)) * 60) / 2
    );
  }

  // ── Settings persistence ──────────────────────────────────────────────
  /**
   * Writes a single field into chrome.storage.local under readaloud_settings,
   * merged with the existing record. Used to remember the user's preferred
   * speed and volume across reads.
   * @param {string} key Settings key, e.g. "playback_speed".
   * @param {any} value New value.
   * @returns {Promise<void>} Never rejects; failures are logged as warnings.
   */
  async function persistSetting(key, value) {
    try {
      const stored = await chrome.storage.local.get(["readaloud_settings"]);
      const current = stored.readaloud_settings || {};
      await chrome.storage.local.set({
        readaloud_settings: { ...current, [key]: value },
      });
    } catch (e) {
      console.warn("readaloud: persistSetting failed", e);
    }
  }

  let _persistVolumeTimer = null;
  /**
   * Save the volume as "playback_volume", debounced: each call cancels the
   * previous pending save and schedules a new one 250 ms later, so only the
   * last value of a burst is written.
   * Volume input fires very frequently (input event on a range slider).
   * @param {number} v Volume, 0 to 1.
   * @returns {void}
   */
  function persistVolume(v) {
    clearTimeout(_persistVolumeTimer);
    _persistVolumeTimer = setTimeout(() => persistSetting("playback_volume", v), 250);
  }

  let _resyncTimer = null;
  /**
   * Show a transient "resynching…" status whenever the highlighter has to
   * correct an index drift: shows it now and hides it 1200 ms after the most
   * recent call.
   * @returns {void}
   */
  function flagResyncing() {
    player?.setResyncing(true);
    clearTimeout(_resyncTimer);
    _resyncTimer = setTimeout(() => player?.setResyncing(false), 1200);
  }

  /**
   * Stop and discard the current read: disconnect all SSE ports, reset the
   * active-stream count, stop the queue, unmount the player, clean up the
   * highlighter, reset the sequencer, and set all per-read state back to its
   * initial value (references to null, block index 0, wrappedCount 0,
   * firstSentenceSeen false). Safe to call when no read is active.
   * @returns {void}
   */
  function cleanup() {
    for (const p of streamPorts) {
      try { p.disconnect(); } catch (_) {}
    }
    streamPorts.clear();
    activeStreams = 0;
    queue?.stop();
    player?.unmount();
    highlighter?.cleanup();
    sequencer?.reset();
    queue = null;
    player = null;
    highlighter = null;
    sequencer = null;
    currentBlockIdx = 0;
    wrappedCount = 0;
    firstSentenceSeen = false;
  }

  /**
   * Runtime message handler for commands from the background worker, popup or
   * options page: cmd "start" calls start(msg), "append" calls append(msg),
   * "stop" calls cleanup(). For these three it replies {ok: true} at once (the
   * work continues asynchronously; failures are logged) and returns true.
   * Any other message is ignored (returns undefined).
   * @param {{cmd:string, text?:string, settings?:object}} msg Command message.
   * @param {chrome.runtime.MessageSender} _sender Unused.
   * @param {function} sendResponse Response callback.
   * @returns {boolean|undefined}
   */
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.cmd === "start") {
      start(msg).catch((err) => console.error("readaloud start failed", err));
      sendResponse({ ok: true });
      return true;
    }
    if (msg?.cmd === "append") {
      append(msg).catch((err) => console.error("readaloud append failed", err));
      sendResponse({ ok: true });
      return true;
    }
    if (msg?.cmd === "stop") {
      cleanup();
      sendResponse({ ok: true });
      return true;
    }
  });

  // Playwright test hook: dispatched as a DOM CustomEvent from the page context.
  // Use `document` (shared across worlds) — `window` is per-world isolated.
  // Mark readiness so the test can wait before dispatching.
  document.documentElement.setAttribute("data-readaloud-ready", "1");

  /**
   * DOM event "readaloud:test-start". Reads the saved settings, merges
   * built-in defaults, then the saved ones, then ev.detail.settings (later
   * wins, shallow), and runs append (if ev.detail.append is truthy) or start
   * with ev.detail.text. Failures are logged.
   * @param {CustomEvent} ev Event with detail {text:string, settings?:object,
   *   append?:boolean}.
   * @returns {Promise<void>}
   */
  document.addEventListener("readaloud:test-start", async (ev) => {
    const detail = /** @type {any} */ (ev).detail || {};
    // Load settings from chrome.storage; merge any overrides from the event.
    const stored = await chrome.storage.local.get(["readaloud_settings"]);
    const defaults = {
      word_highlight: { enabled: true, color: "#fff176", opacity: 0.8 },
      full_highlight: { enabled: false, color: "#b3e5fc", opacity: 0.25 },
      keep_warm_minutes: 15,
      player_location: "up",
      num_initial_sentences: 3,
      voice: "af_heart",
      model: "kokoro",
      sentence_delimiter: ".",
      max_sentence_word_count: 50,
      server_url: "http://127.0.0.1:8788",
    };
    const settings = { ...defaults, ...(stored.readaloud_settings || {}), ...(detail.settings || {}) };
    const fn = detail.append ? append : start;
    fn({ text: detail.text, settings }).catch((err) => console.error("readaloud test trigger failed", err));
  });

  // Test hook for the Download action.
  /** DOM event "readaloud:test-download": runs downloadMp3 (errors logged).
   *  @returns {void} */
  document.addEventListener("readaloud:test-download", () => {
    downloadMp3().catch((err) => console.error("readaloud test download failed", err));
  });
})();
