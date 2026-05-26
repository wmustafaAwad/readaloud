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

    let resp;
    try {
      resp = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
        body,
        signal: abortCtrl.signal,
      });
    } catch (e) {
      player?.setError(
        `Server not running at ${settings.server_url}. Start it: python -m uvicorn server.app:app --port 8788`
      );
      return;
    }
    if (!resp.ok) {
      player?.setError(`Server returned HTTP ${resp.status}`);
      return;
    }

    const reader = resp.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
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
    if (event === "status") {
      player?.setModelStatus(data.phase);
    } else if (event === "sentence") {
      const audio = decodeBase64Float32(data.audio_b64);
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
})();
