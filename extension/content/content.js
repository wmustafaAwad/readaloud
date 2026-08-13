// Per-tab orchestrator: receives "start" from background, captures the selection,
// drives the highlighter + audio queue + player.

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

  /** A range is usable for highlighting only if both its boundary containers
   *  are still attached to the live document. */
  function rangeConnected(range) {
    try {
      return !!range &&
        range.startContainer?.isConnected === true &&
        range.endContainer?.isConnected === true;
    } catch (_) {
      return false;
    }
  }

  function normWS(s) {
    return (s || "").replace(/\s+/g, " ").trim();
  }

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

  /** "Append ReadAloud": add the newly selected text to the active read on this
   *  tab — continuing media position, word indices, highlighting and player
   *  state. If nothing is playing yet, behaves exactly like start(). */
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

  // Each call opens an independent SSE stream (its own port + ack-retry). We
  // track active streams in a set so an "Append ReadAloud" can run a second
  // stream concurrently with the first without tearing it down — end-of-stream
  // is only declared once the LAST active stream has finished.
  function openStream(url, body, blockIdx) {
    activeStreams += 1;
    let finished = false;
    let attempt = 0;
    let port = null;
    // Per-stream sentence counter — server sentence idx resets to 0 per stream,
    // so we number within-block ourselves and tag each sentence (block, within)
    // for the sequencer.
    const ctx = { blockIdx, within: 0 };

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

  function computeObservedWpm(alignment, mediaPos) {
    const spoken = alignment.filter((w) => w.mediaEnd < mediaPos);
    if (spoken.length < 2) return 183;
    const elapsedMin =
      (spoken[spoken.length - 1].mediaEnd - spoken[0].mediaStart) / 60;
    return elapsedMin > 0 ? spoken.length / elapsedMin : 183;
  }

  function estimateRemainingSec(wordsLeft, observedWpm) {
    const baseline = 183;
    return (
      ((wordsLeft / baseline) * 60) / 2 +
      ((wordsLeft / Math.max(1, observedWpm)) * 60) / 2
    );
  }

  // ── Settings persistence ──────────────────────────────────────────────
  // Writes a single field into chrome.storage.local under readaloud_settings,
  // merged with the existing record. Used to remember the user's preferred
  // speed and volume across reads.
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

  // Volume input fires very frequently (input event on a range slider).
  // Debounce writes so we don't thrash chrome.storage.
  let _persistVolumeTimer = null;
  function persistVolume(v) {
    clearTimeout(_persistVolumeTimer);
    _persistVolumeTimer = setTimeout(() => persistSetting("playback_volume", v), 250);
  }

  // Show a transient "resynching…" status whenever the highlighter has to
  // correct an index drift, clearing shortly after the drift stops.
  let _resyncTimer = null;
  function flagResyncing() {
    player?.setResyncing(true);
    clearTimeout(_resyncTimer);
    _resyncTimer = setTimeout(() => player?.setResyncing(false), 1200);
  }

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
  document.addEventListener("readaloud:test-download", () => {
    downloadMp3().catch((err) => console.error("readaloud test download failed", err));
  });
})();
