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
    // normalized match — a partial overlap means we'd wrap the wrong span.
    if (lastSelectionRange) {
      const stashed = normWS(lastSelectionText);
      console.log("[readaloud]   stash candidate:", stashed.slice(0, 80));
      if (stashed === want) return lastSelectionRange.cloneRange();
    } else {
      console.log("[readaloud]   no stashed range");
    }

    // 2) Try the live selection.
    const sel = window.getSelection();
    if (sel && sel.rangeCount) {
      const live = normWS(sel.toString());
      console.log("[readaloud]   live selection:", live.slice(0, 80));
      if (live === want) return sel.getRangeAt(0).cloneRange();
    } else {
      console.log("[readaloud]   no live selection");
    }

    // 3) Scan the document for a whitespace-normalized match.
    const found = findRangeForNormalizedText(document.body, want);
    if (found) {
      console.log("[readaloud]   recovered via document scan");
      return found;
    }
    console.log("[readaloud]   all strategies failed");
    return null;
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
    player = new NS.Player({
      placement: settings.player_location,
      onPlayPause: (playing) => (playing ? queue?.resume() : queue?.pause()),
      onStop: () => cleanup(),
      onSpeed: (r) => queue?.setSpeed(r),
      onVolume: (v) => queue?.setVolume(v),
      onPrev:    () => queue?.prevSentence(),
      onNext:    () => queue?.nextSentence(),
      onRestart: () => {
        const args = lastStartArgs;
        if (args) start(args).catch((e) => console.error("readaloud restart failed", e));
      },
    });
    player.mount();
    player.setModelStatus("loading");

    highlighter = new NS.Highlighter();
    highlighter.setStyles(settings.full_highlight, settings.word_highlight);

    const range = captureSelectionRange(text);
    if (!range) {
      player.setError("Lost track of the selection. Re-select the text and try again.");
      return;
    }
    wrappedCount = highlighter.wrapRange(range);

    // Wire the player's Play button to also resume the AudioContext if it's
    // suspended by Chrome's autoplay policy. The right-click menu gesture
    // typically doesn't carry far enough to satisfy the policy automatically.
    player.setPlayHandler(async () => {
      const playing = player.togglePlaying();
      if (playing) {
        if (queue?.ctx?.state === "suspended") {
          await queue.ctx.resume();
        } else {
          queue?.resume();
        }
      } else {
        queue?.pause();
      }
    });

    let doneAnnounced = false;
    queue.onWordAdvance = (idx, alignment, now) => {
      highlighter?.setActive(idx);
      player?.setCurrentTime(queue.currentTime());
      const spoken = alignment.filter((w) => w.absEnd < now).length;
      player?.setWordCount(spoken);

      if (queue.endOfStream) {
        // Server is done generating — total is now exactly the scheduled
        // audio's duration, no estimate.
        player?.setTotalEstimate(queue.totalScheduledDuration());
        if (queue.isFinished() && !doneAnnounced) {
          doneAnnounced = true;
          player?.setBuffering(false);
          player?.setModelStatus("done");
        }
      } else {
        const wordsLeft = Math.max(0, wrappedCount - alignment.length);
        const observedWpm = computeObservedWpm(alignment, now);
        const estLeftS = estimateRemainingSec(wordsLeft, observedWpm);
        player?.setTotalEstimate(queue.totalScheduledDuration() + estLeftS);
      }
    };
    queue.onBuffering = (b) => {
      // Suppress the buffering indicator once the stream is closed — anything
      // past the last scheduled audio is end-of-content, not a stall.
      if (queue.endOfStream) {
        player?.setBuffering(false);
        return;
      }
      player?.setBuffering(b);
    };

    await queue.start();

    // If the AudioContext started suspended (Chrome autoplay policy), flip the
    // player into a "click ⏵ to start" state instead of pretending we're playing.
    if (queue.ctx?.state === "suspended") {
      player.setPaused(true);
      player.setModelStatus("ready_click_play");
    }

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

    streamPort = chrome.runtime.connect({ name: "readaloud-stream" });
    streamPort.onMessage.addListener((msg) => {
      if (msg?.kind === "sse") {
        handleEvent({ event: msg.event, data: msg.data });
      } else if (msg?.kind === "error") {
        player?.setError(msg.message);
      } else if (msg?.kind === "end") {
        // Background finished forwarding; nothing more to do.
      }
    });
    streamPort.postMessage({ cmd: "start", url, body });
  }

  function handleEvent({ event, data }) {
    console.log("[readaloud] SSE event:", event, data?.idx ?? data?.phase ?? "");
    if (event === "status") {
      player?.setModelStatus(data.phase);
    } else if (event === "sentence") {
      const audio = decodeBase64Float32(data.audio_b64);
      console.log("[readaloud]   decoded audio samples=", audio.length, "words=", data.words?.length);
      // Reconcile FIRST so the wordList indices match the audio queue's
      // globalIdx counter for the words about to be enqueued.
      highlighter?.reconcileWithServerWords(data.words || []);
      queue?.enqueueSentence(audio, data.sample_rate, data.words, data.idx);
    } else if (event === "error") {
      player?.setError(data?.message || "Unknown server error");
    } else if (event === "done") {
      // Tell the queue no more audio is coming. The "done" status text is
      // written later, by onWordAdvance, once the queued audio has fully
      // played out (queue.isFinished()). Locking the total here so the
      // displayed time stops drifting from this moment forward.
      queue?.markEndOfStream();
      if (queue) player?.setTotalEstimate(queue.totalScheduledDuration());
    }
  }

  function computeObservedWpm(alignment, now) {
    const spoken = alignment.filter((w) => w.absEnd < now);
    if (spoken.length < 2) return 183;
    const elapsedMin =
      (spoken[spoken.length - 1].absEnd - spoken[0].absStart) / 60;
    return elapsedMin > 0 ? spoken.length / elapsedMin : 183;
  }

  function estimateRemainingSec(wordsLeft, observedWpm) {
    const baseline = 183;
    return (
      ((wordsLeft / baseline) * 60) / 2 +
      ((wordsLeft / Math.max(1, observedWpm)) * 60) / 2
    );
  }

  function cleanup() {
    try { streamPort?.disconnect(); } catch (_) {}
    queue?.stop();
    player?.unmount();
    highlighter?.cleanup();
    streamPort = null;
    queue = null;
    player = null;
    highlighter = null;
    wrappedCount = 0;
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
