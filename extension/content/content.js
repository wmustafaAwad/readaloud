// Per-tab orchestrator: receives "start" from background, captures the selection,
// drives the highlighter + audio queue + player.

(function () {
  const NS = (window.__ReadAloud ||= {});
  if (NS.contentLoaded) return;
  NS.contentLoaded = true;

  let highlighter = null;
  let queue = null;
  let player = null;
  let streamPort = null;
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
    queue = new NS.AudioQueue();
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
    });
    player.mount();
    player.setServerPhase("loading_model");
    player.setPlaybackPhase("idle");

    highlighter = new NS.Highlighter();
    highlighter.setStyles(settings.full_highlight, settings.word_highlight);

    const range = captureSelectionRange(text);
    if (!range) {
      player.setError("Lost track of the selection. Re-select the text and try again.");
      return;
    }
    wrappedCount = highlighter.wrapRange(range);

    // The play button always toggles between pause and resume. The user's
    // click satisfies any pending autoplay policy automatically.
    player.setPlayHandler(() => {
      const playing = player.togglePlaying();
      if (playing) queue?.resume();
      else queue?.pause();
    });

    let lastPlaybackPhase = null;
    queue.onWordAdvance = (idx, alignment, mediaPos) => {
      highlighter?.setActive(idx);
      player?.setCurrentTime(queue.currentTime());
      const spoken = alignment.filter((w) => w.mediaEnd < mediaPos).length;
      player?.setWordCount(spoken);

      if (queue.endOfStream) {
        // Server is done generating — total is exactly the sum of generated
        // buffer durations, no estimate.
        player?.setTotalEstimate(queue.totalScheduledDuration());
      } else {
        const wordsLeft = Math.max(0, wrappedCount - alignment.length);
        const observedWpm = computeObservedWpm(alignment, mediaPos);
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

    await queue.start();

    // Delegate the SSE fetch to the background service worker so it runs in the
    // extension's own origin. This keeps PNA happy on HTTPS pages and uses the
    // extension's host_permissions instead of the page's.
    const url = `${settings.server_url}/tts/stream`;
    const body = JSON.stringify({
      text,
      voice: settings.voice,
      model: settings.model,
      sentence_delimiter: settings.sentence_delimiter,
      max_sentence_word_count: settings.max_sentence_word_count,
      num_initial_sentences: settings.num_initial_sentences,
    });

    openStream(url, body);
  }

  // Robust SSE-port open with ack-based retry. MV3 terminates the background
  // service worker after ~30 s idle; a connect + first postMessage to a
  // dormant SW can race its startup and the start message gets dropped — the
  // symptom is a player stuck on "loading model" until the page is refreshed.
  // We retry the connection if neither an ack nor any event arrives quickly.
  const MAX_STREAM_ATTEMPTS = 4;
  let _streamAttempt = 0;
  let _ackTimer = null;

  function openStream(url, body) {
    _streamAttempt += 1;
    try { streamPort?.disconnect(); } catch (_) {}

    let acked = false;
    let gotEvent = false;
    const port = chrome.runtime.connect({ name: "readaloud-stream" });
    streamPort = port;

    const retry = () => {
      if (streamPort !== port) return;            // superseded by a newer open
      if (acked || gotEvent) return;              // connection is healthy
      if (_streamAttempt >= MAX_STREAM_ATTEMPTS) {
        player?.setError("Could not reach the background service. Try again.");
        return;
      }
      try { port.disconnect(); } catch (_) {}
      openStream(url, body);
    };

    port.onMessage.addListener((msg) => {
      if (msg?.kind === "ack") {
        acked = true;
        clearTimeout(_ackTimer);
        return;
      }
      gotEvent = true;
      clearTimeout(_ackTimer);
      if (msg?.kind === "sse") handleEvent({ event: msg.event, data: msg.data });
      else if (msg?.kind === "error") player?.setError(msg.message);
      else if (msg?.kind === "end") { /* background finished forwarding */ }
    });

    port.onDisconnect.addListener(() => {
      // SW died before we heard anything — reconnect.
      if (!acked && !gotEvent) retry();
    });

    port.postMessage({ cmd: "start", url, body });

    // No ack and no events within the window → the start message was likely
    // dropped against a waking SW. Reconnect.
    clearTimeout(_ackTimer);
    _ackTimer = setTimeout(retry, 2500);
  }

  let firstSentenceSeen = false;

  function handleEvent({ event, data }) {
    console.log("[readaloud] SSE event:", event, data?.idx ?? data?.phase ?? "");
    if (event === "status") {
      if (data.phase === "model_loading") player?.setServerPhase("loading_model");
      else if (data.phase === "model_ready") player?.setServerPhase("ready");
    } else if (event === "sentence") {
      const audio = decodeBase64Float32(data.audio_b64);
      console.log("[readaloud]   decoded audio samples=", audio.length, "words=", data.words?.length);
      if (!firstSentenceSeen) {
        firstSentenceSeen = true;
        player?.setServerPhase("generating");
      }
      // Reconcile FIRST so the wordList indices match the audio queue's
      // globalIdx counter for the words about to be enqueued.
      highlighter?.reconcileWithServerWords(data.words || []);
      queue?.enqueueSentence(audio, data.sample_rate, data.words, data.idx);
    } else if (event === "error") {
      player?.setError(data?.message || "Unknown server error");
    } else if (event === "done") {
      queue?.markEndOfStream();
      if (queue) player?.setTotalEstimate(queue.totalScheduledDuration());
      player?.setServerPhase("generation_done");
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

  function cleanup() {
    clearTimeout(_ackTimer);
    try { streamPort?.disconnect(); } catch (_) {}
    queue?.stop();
    player?.unmount();
    highlighter?.cleanup();
    streamPort = null;
    queue = null;
    player = null;
    highlighter = null;
    wrappedCount = 0;
    firstSentenceSeen = false;
    _streamAttempt = 0;
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.cmd === "start") {
      start(msg).catch((err) => console.error("readaloud start failed", err));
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
    start({ text: detail.text, settings }).catch((err) => console.error("readaloud test trigger failed", err));
  });
})();
