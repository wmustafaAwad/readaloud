// Per-tab orchestrator: receives "start" from background, captures the selection,
// drives the highlighter + audio queue + player.

(function () {
  const NS = (window.__ReadAloud ||= {});
  if (NS.contentLoaded) return;
  NS.contentLoaded = true;

  let highlighter = null;
  let queue = null;
  let player = null;
  let abortCtrl = null;
  let settingsCached = null;
  let wrappedCount = 0;

  function captureSelectionRange(selectionText) {
    const sel = window.getSelection();
    if (sel && sel.rangeCount && sel.toString().trim() === selectionText.trim()) {
      return sel.getRangeAt(0).cloneRange();
    }
    return findRangeForText(document.body, selectionText.trim());
  }

  function findRangeForText(root, text) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
    let combined = "";
    const nodes = [];
    let n;
    while ((n = walker.nextNode())) {
      nodes.push({ node: n, offset: combined.length });
      combined += n.data;
    }
    const idx = combined.indexOf(text);
    if (idx === -1) return null;
    const range = document.createRange();
    const startInfo = nodes.find(
      (x) => x.offset + x.node.data.length > idx
    );
    const endInfo = nodes.find(
      (x) => x.offset + x.node.data.length >= idx + text.length
    );
    if (!startInfo || !endInfo) return null;
    range.setStart(startInfo.node, idx - startInfo.offset);
    range.setEnd(endInfo.node, idx + text.length - endInfo.offset);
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
    highlighter = new NS.Highlighter();
    highlighter.setStyles(settings.full_highlight, settings.word_highlight);

    const range = captureSelectionRange(text);
    if (!range) {
      console.warn("readaloud: could not locate selection range");
      return;
    }
    wrappedCount = highlighter.wrapRange(range);

    queue = new NS.AudioQueue();
    player = new NS.Player({
      placement: settings.player_location,
      onPlayPause: (playing) => (playing ? queue?.resume() : queue?.pause()),
      onStop: () => cleanup(),
      onSpeed: (r) => queue?.setSpeed(r),
      onVolume: (v) => queue?.setVolume(v),
    });
    player.mount();
    player.setModelStatus("loading");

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

    queue.onWordAdvance = (idx, alignment, now) => {
      highlighter?.setActive(idx);
      player?.setCurrentTime(queue.currentTime());
      const spoken = alignment.filter((w) => w.absEnd < now).length;
      player?.setWordCount(spoken);
      const wordsLeft = Math.max(0, wrappedCount - alignment.length);
      const observedWpm = computeObservedWpm(alignment, now);
      const estLeftS = estimateRemainingSec(wordsLeft, observedWpm);
      player?.setTotalEstimate(queue.totalScheduledDuration() + estLeftS);
    };
    queue.onBuffering = (b) => player?.setBuffering(b);

    await queue.start();

    // If the AudioContext started suspended (Chrome autoplay policy), flip the
    // player into a "click ⏵ to start" state instead of pretending we're playing.
    if (queue.ctx?.state === "suspended") {
      player.setPaused(true);
      player.setModelStatus("ready_click_play");
    }

    abortCtrl = new AbortController();
    const url = `${settings.server_url}/tts/stream`;
    const body = JSON.stringify({
      text,
      voice: settings.voice,
      model: settings.model,
      sentence_delimiter: settings.sentence_delimiter,
      max_sentence_word_count: settings.max_sentence_word_count,
      num_initial_sentences: settings.num_initial_sentences,
    });

    console.log("[readaloud] fetching SSE", url);
    let resp;
    try {
      resp = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
        body,
        signal: abortCtrl.signal,
      });
      console.log("[readaloud] fetch resp:", resp.status, resp.statusText, "body?", !!resp.body);
    } catch (e) {
      console.log("[readaloud] fetch THREW:", String(e));
      player?.setError(
        `Server unreachable at ${settings.server_url}: ${String(e)}`
      );
      return;
    }
    if (!resp.ok) {
      console.log("[readaloud] fetch !ok:", resp.status);
      player?.setError(`Server returned HTTP ${resp.status}`);
      return;
    }

    const reader = resp.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      // sse-starlette uses CRLF; normalize so we can split on \n\n uniformly.
      buf += dec.decode(value, { stream: true }).replace(/\r\n/g, "\n");
      let idx;
      while ((idx = buf.indexOf("\n\n")) !== -1) {
        const chunk = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const ev = parseSSE(chunk);
        if (!ev) continue;
        handleEvent(ev);
      }
    }
  }

  function parseSSE(chunk) {
    const lines = chunk.split("\n");
    let event = "message";
    let data = "";
    for (const ln of lines) {
      if (ln.startsWith("event:")) event = ln.slice(6).trim();
      else if (ln.startsWith("data:")) data += ln.slice(5).trim();
    }
    try {
      return { event, data: data ? JSON.parse(data) : null };
    } catch {
      return { event, data: null };
    }
  }

  function handleEvent({ event, data }) {
    console.log("[readaloud] SSE event:", event, data?.idx ?? data?.phase ?? "");
    if (event === "status") {
      player?.setModelStatus(data.phase);
    } else if (event === "sentence") {
      const audio = decodeBase64Float32(data.audio_b64);
      console.log("[readaloud]   decoded audio samples=", audio.length, "words=", data.words?.length);
      queue?.enqueueSentence(audio, data.sample_rate, data.words, data.idx);
    } else if (event === "error") {
      player?.setError(data?.message || "Unknown server error");
    } else if (event === "done") {
      player?.setModelStatus("done");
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
    abortCtrl?.abort();
    queue?.stop();
    player?.unmount();
    highlighter?.cleanup();
    abortCtrl = null;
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
