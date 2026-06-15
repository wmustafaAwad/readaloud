// MV3 service worker: context menu + message broker for content scripts.

import { loadSettings } from "./defaults.js";

const MENU_PARENT = "readaloud_parent";
const MENU_READ = "readaloud_read";
const MENU_APPEND = "readaloud_append";
const MENU_CUSTOM = "readaloud_custom";
const MENU_OPEN_PDF = "readaloud_open_pdf";

const CONTENT_FILES = [
  "content/highlighter.js",
  "content/clock_interpolator.js",
  "content/audio_queue_proxy.js",
  "content/mp3.js",
  "content/player.js",
  "content/stream_sequencer.js",
  "content/content.js",
];

// ── Offscreen audio document ───────────────────────────────────────────────
// Audio plays in an offscreen document (extension origin) so a page's CSP
// (media-src) cannot block our blob: WAV media. The SW owns the single
// document's lifecycle.
const OFFSCREEN_PATH = "offscreen/offscreen.html";
let _offscreenCreating = null; // in-flight create promise guards the race

async function hasOffscreen() {
  if (chrome.runtime.getContexts) {
    const ctxs = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
    return ctxs.length > 0;
  }
  return await chrome.offscreen.hasDocument();
}

async function ensureOffscreen() {
  if (await hasOffscreen()) return;
  if (_offscreenCreating) { await _offscreenCreating; return; }
  _offscreenCreating = chrome.offscreen
    .createDocument({
      url: OFFSCREEN_PATH,
      reasons: ["AUDIO_PLAYBACK"],
      justification:
        "Play synthesized speech audio off the page so page CSP (media-src) cannot block blob: media.",
    })
    .catch((e) => {
      // Another caller may have created it between hasOffscreen() and here.
      if (!String(e).includes("Only a single offscreen")) throw e;
    })
    .finally(() => { _offscreenCreating = null; });
  await _offscreenCreating;
}

// Test seam: a context's own onMessage listener never receives its own
// sendMessage, so the e2e test drives ensureOffscreen directly via the SW.
globalThis.__raEnsureOffscreen = ensureOffscreen;

// ── Audio command routing (single-active-read) ─────────────────────────────
// content → SW: chrome.runtime.sendMessage({ raAudio: cmd }). The SW forwards
// the command to the offscreen doc over a dedicated, ordered port (avoids the
// broadcast double-delivery that a re-sent runtime message would cause).
// offscreen → SW (over the port) → owner content tab via chrome.tabs.sendMessage.
let _offscreenPort = null;
let _portWaiters = [];
let _audioOwner = null; // { tabId, sessionId } — the single active read

// The MV3 service worker is evicted after ~30s idle, wiping in-memory state.
// Persist the playback owner in session storage so that after the SW restarts
// (woken by the offscreen doc reconnecting its port), it can still relay the
// offscreen's clock events to the owning tab — otherwise the elapsed time
// overshoots the total and never reaches "playback done".
chrome.storage.session.get("raAudioOwner").then((r) => {
  if (r && r.raAudioOwner && !_audioOwner) _audioOwner = r.raAudioOwner;
}).catch(() => {});
function setAudioOwner(owner) {
  _audioOwner = owner;
  try { chrome.storage.session.set({ raAudioOwner: owner }); } catch (_) {}
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "ra-audio-offscreen") return;
  _offscreenPort = port;
  _portWaiters.forEach((resolve) => resolve(port));
  _portWaiters = [];
  port.onMessage.addListener((m) => {
    // Forward host events to the OWNER tab only (no broadcast leakage).
    if (_audioOwner?.tabId != null && m?.sessionId === _audioOwner.sessionId) {
      chrome.tabs.sendMessage(_audioOwner.tabId, { from: "offscreen", ...m }).catch(() => {});
    }
  });
  port.onDisconnect.addListener(() => { if (_offscreenPort === port) _offscreenPort = null; });
});

async function getOffscreenPort() {
  if (_offscreenPort) return _offscreenPort;
  await ensureOffscreen();
  if (_offscreenPort) return _offscreenPort;
  return new Promise((resolve) => _portWaiters.push(resolve));
}

async function routeAudioCommand(cmd, senderTabId) {
  // A "reset" claims playback ownership for the sending tab. Single-active-read:
  // a new read anywhere stops the previous owner's read.
  if (cmd.type === "ra-audio:reset" && senderTabId != null) {
    if (_audioOwner && _audioOwner.tabId !== senderTabId) {
      chrome.tabs.sendMessage(_audioOwner.tabId, { cmd: "stop" }).catch(() => {});
    }
    setAudioOwner({ tabId: senderTabId, sessionId: cmd.sessionId });
  }
  const port = await getOffscreenPort();
  try { port.postMessage(cmd); } catch (_) {}
}

// Owner tab closed → stop offscreen playback.
chrome.tabs.onRemoved.addListener((tabId) => {
  if (_audioOwner?.tabId === tabId) {
    if (_offscreenPort) {
      try { _offscreenPort.postMessage({ type: "ra-audio:stop", sessionId: _audioOwner.sessionId }); } catch (_) {}
    }
    setAudioOwner(null);
  }
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({
    id: MENU_PARENT,
    title: "ReadAloud",
    contexts: ["selection"],
  });
  chrome.contextMenus.create({
    id: MENU_READ,
    parentId: MENU_PARENT,
    title: "Read aloud",
    contexts: ["selection"],
  });
  chrome.contextMenus.create({
    id: MENU_APPEND,
    parentId: MENU_PARENT,
    title: "Append read aloud",
    contexts: ["selection"],
  });
  chrome.contextMenus.create({
    id: MENU_CUSTOM,
    parentId: MENU_PARENT,
    title: "Custom read aloud",
    contexts: ["selection"],
  });
  // PDF: open the current PDF in the ReadAloud viewer (text layer + highlight).
  // Only shown on .pdf documents.
  chrome.contextMenus.create({
    id: MENU_OPEN_PDF,
    title: "Open PDF in ReadAloud (with highlighting)",
    contexts: ["page", "frame"],
    documentUrlPatterns: ["*://*/*.pdf", "*://*/*.pdf?*", "file://*/*.pdf", "file://*/*.pdf?*"],
  });
});

function openPdfViewer(pdfUrl) {
  if (!pdfUrl) return;
  const viewer = chrome.runtime.getURL("pdfviewer/viewer.html") + "?file=" + encodeURIComponent(pdfUrl);
  chrome.tabs.create({ url: viewer });
}

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === MENU_OPEN_PDF) {
    openPdfViewer(info.frameUrl || info.pageUrl || tab?.url);
    return;
  }

  if (!tab?.id || !info.selectionText) return;

  if (info.menuItemId === MENU_CUSTOM) {
    // Stash the pending text so the options page can offer "Read with these settings now"
    await chrome.storage.session.set({
      readaloud_pending: { text: info.selectionText, tabId: tab.id, ts: Date.now() },
    });
    await chrome.runtime.openOptionsPage();
    return;
  }

  const cmd = info.menuItemId === MENU_APPEND ? "append" : "start";
  const settings = await loadSettings();
  await sendCmdToTab(tab.id, cmd, info.selectionText, settings);
});

/** Send a start/append command, auto-injecting content scripts if the tab
 *  doesn't have them yet. */
async function sendCmdToTab(tabId, cmd, text, settings) {
  const payload = { cmd, text, settings, custom: false };
  try {
    await chrome.tabs.sendMessage(tabId, payload);
    return;
  } catch (e) {
    // Tab predates the extension load / reload — inject now and retry once.
    console.info("readaloud: injecting content scripts on demand");
  }
  try {
    await chrome.scripting.insertCSS({ target: { tabId }, files: ["content/styles.css"] });
    await chrome.scripting.executeScript({ target: { tabId }, files: CONTENT_FILES });
    // Give the listener a tick to register before we send the message.
    await new Promise((r) => setTimeout(r, 50));
    await chrome.tabs.sendMessage(tabId, payload);
  } catch (err) {
    console.warn("readaloud: could not inject into tab", err);
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // Audio command from a content script → forward to the offscreen doc.
  if (msg?.raAudio) {
    routeAudioCommand(msg.raAudio, sender.tab?.id);
    return false;
  }

  // Test hook (Playwright): create the offscreen doc and ping it.
  if (msg?.cmd === "ra_test_ensure_offscreen") {
    ensureOffscreen()
      .then(() => chrome.runtime.sendMessage({ type: "ra-offscreen:ping" }))
      .then((ping) => sendResponse({ ok: true, ping }))
      .catch((e) => sendResponse({ ok: false, error: String(e) }));
    return true;
  }

  // Test hook (Playwright).
  if (msg?.cmd === "readaloud_test_trigger" && sender.tab?.id) {
    loadSettings().then((settings) => {
      chrome.tabs.sendMessage(sender.tab.id, {
        cmd: "start",
        text: msg.text,
        settings,
        custom: false,
      });
      sendResponse({ ok: true });
    });
    return true;
  }

  // (MP3 encoding now happens in the offscreen document, where lamejs is
  // loaded — no page-side lamejs injection needed.)
});

// SSE proxy: the content script connects to this port and asks us to fetch the
// TTS stream from the local server. Doing the fetch from the service worker
// (extension origin) instead of the content script (page origin) keeps the
// request inside our extension's host_permissions and avoids the Chrome
// Private-Network-Access prompt that would otherwise pop up on HTTPS pages.
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "readaloud-stream") return;

  const abortCtrl = new AbortController();
  let closed = false;
  const safePost = (msg) => {
    if (closed) return;
    try { port.postMessage(msg); } catch (_) { /* port disconnected */ }
  };

  port.onDisconnect.addListener(() => {
    closed = true;
    abortCtrl.abort();
  });

  port.onMessage.addListener(async (msg) => {
    if (msg?.cmd !== "start") return;
    // Immediately acknowledge so the content script knows the service worker
    // is awake and processing — distinct from the (possibly slow) model load.
    // If the content script doesn't see this ack quickly it reconnects,
    // self-healing the dormant-SW / dropped-first-message race.
    safePost({ kind: "ack" });
    const { url, body } = msg;
    try {
      const resp = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
        body,
        signal: abortCtrl.signal,
      });
      if (!resp.ok) {
        safePost({ kind: "error", message: `Server returned HTTP ${resp.status}` });
        return;
      }

      const reader = resp.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true }).replace(/\r\n/g, "\n");
        let idx;
        while ((idx = buf.indexOf("\n\n")) !== -1) {
          const chunk = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const ev = parseSSE(chunk);
          if (ev) safePost({ kind: "sse", event: ev.event, data: ev.data });
        }
      }
      safePost({ kind: "end" });
    } catch (e) {
      if (e?.name !== "AbortError") {
        safePost({ kind: "error", message: `Server unreachable: ${String(e)}` });
      }
    }
  });
});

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
