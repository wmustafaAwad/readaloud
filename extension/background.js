/**
 * MV3 service worker (background script) of the ReadAloud extension.
 *
 * Responsibilities, each independent but sharing the module state below:
 *  1. Context menu: on install it creates a "ReadAloud" selection menu with
 *     "Read aloud", "Append read aloud" and "Custom read aloud", plus an "Open
 *     PDF in ReadAloud" item on .pdf pages. Clicks are turned into "start" /
 *     "append" commands sent to the tab's content scripts (injected on demand
 *     if absent), or into the options page ("Custom") or the PDF viewer.
 *  2. Offscreen audio document: creates and tracks the single offscreen
 *     document that plays audio, relays audio commands from content scripts to
 *     it over a long-lived port named "ra-audio-offscreen", and relays its
 *     events back to the one tab that owns playback (the "audio owner",
 *     persisted in session storage because the service worker can be evicted).
 *  3. SSE proxy: a port named "readaloud-stream" lets a content script ask the
 *     worker to POST to the TTS server and relays the parsed Server-Sent
 *     Events back as messages of the form {kind: "ack" | "sse" | "error" |
 *     "end", ...}.
 *
 * Module state: _offscreenCreating (in-flight creation promise or null),
 * _offscreenPort (port to the offscreen document or null), _portWaiters
 * (resolvers waiting for that port), _audioOwner ({tabId, sessionId} or null).
 */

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

/**
 * Report whether an offscreen document currently exists.
 * Uses chrome.runtime.getContexts when available, else chrome.offscreen.hasDocument.
 * @returns {Promise<boolean>} true if at least one offscreen document exists.
 * @throws Rejects if the underlying chrome API call rejects.
 */
async function hasOffscreen() {
  if (chrome.runtime.getContexts) {
    const ctxs = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
    return ctxs.length > 0;
  }
  return await chrome.offscreen.hasDocument();
}

/**
 * Create the offscreen audio document unless one already exists.
 * Concurrent calls share one in-flight creation. A creation error whose text
 * contains "Only a single offscreen" is ignored (another caller won the race).
 * @returns {Promise<void>} resolves once a document exists.
 * @throws Rejects with any other error from chrome.offscreen.createDocument.
 */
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
/**
 * Record who owns audio playback, in memory and in session storage.
 * @param {{tabId:number, sessionId:string}|null} owner New owner, or null to clear.
 * @returns {void} Never throws (storage errors are swallowed).
 */
function setAudioOwner(owner) {
  _audioOwner = owner;
  try { chrome.storage.session.set({ raAudioOwner: owner }); } catch (_) {}
}

/**
 * Port listener for the offscreen document (port name "ra-audio-offscreen";
 * other names are ignored). Stores the port, wakes everything waiting in
 * getOffscreenPort, and forwards each message from the port to the audio
 * owner's tab as {from: "offscreen", ...message}, but only when an owner with
 * a tabId exists and message.sessionId equals the owner's sessionId; other
 * messages are dropped. Clears the stored port when it disconnects.
 * @param {chrome.runtime.Port} port The connecting port.
 * @returns {void}
 */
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

/**
 * Get the port to the offscreen document, creating the document if needed.
 * Returns the stored port at once if present; otherwise ensures the document
 * exists and waits (with no timeout) until the document connects its port.
 * @returns {Promise<chrome.runtime.Port>} the connected port.
 */
async function getOffscreenPort() {
  if (_offscreenPort) return _offscreenPort;
  await ensureOffscreen();
  if (_offscreenPort) return _offscreenPort;
  return new Promise((resolve) => _portWaiters.push(resolve));
}

/**
 * Forward an audio command from a content script to the offscreen document.
 * A command with type "ra-audio:reset" and a non-null sender tab id makes that
 * tab the audio owner (sessionId = cmd.sessionId); if a different tab was the
 * owner, that tab is first sent {cmd: "stop"}. Any other command leaves the
 * owner unchanged. Errors posting to the port are swallowed.
 * @param {{type:string, sessionId?:string}} cmd Audio command; passed on unchanged.
 * @param {number|undefined} senderTabId Id of the tab that sent it, if any.
 * @returns {Promise<void>}
 */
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

/**
 * Tab-closed listener: if the closed tab is the audio owner, posts
 * {type: "ra-audio:stop", sessionId} to the offscreen port (when connected)
 * and clears the owner. Closing any other tab does nothing.
 * @param {number} tabId Id of the removed tab.
 * @returns {void}
 */
chrome.tabs.onRemoved.addListener((tabId) => {
  if (_audioOwner?.tabId === tabId) {
    if (_offscreenPort) {
      try { _offscreenPort.postMessage({ type: "ra-audio:stop", sessionId: _audioOwner.sessionId }); } catch (_) {}
    }
    setAudioOwner(null);
  }
});

/**
 * Install listener: creates the context-menu items. The parent and its three
 * children (read / append / custom) appear only when text is selected; the
 * PDF item appears in "page" and "frame" contexts on URLs ending in .pdf
 * (optionally followed by a query string) over any scheme-host or file://.
 * @returns {void}
 */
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

/**
 * Open the extension's PDF viewer in a new tab for a PDF URL.
 * @param {string} pdfUrl URL of the PDF; it is URI-encoded into the "file"
 *   query parameter of pdfviewer/viewer.html.
 * @returns {void} Does nothing if pdfUrl is falsy (empty string, undefined).
 */
function openPdfViewer(pdfUrl) {
  if (!pdfUrl) return;
  const viewer = chrome.runtime.getURL("pdfviewer/viewer.html") + "?file=" + encodeURIComponent(pdfUrl);
  chrome.tabs.create({ url: viewer });
}

/**
 * Context-menu click handler.
 * - "Open PDF" item: opens the viewer for info.frameUrl, else info.pageUrl,
 *   else tab.url.
 * - Any other item is ignored when the tab has no id or there is no selected
 *   text.
 * - "Custom read aloud": stores {text, tabId, ts: Date.now()} under
 *   "readaloud_pending" in session storage and opens the options page.
 * - "Append read aloud" sends cmd "append"; every other remaining item sends
 *   cmd "start", with the selected text and the current saved settings.
 * @param {chrome.contextMenus.OnClickData} info Click data (menuItemId,
 *   selectionText, frameUrl, pageUrl).
 * @param {chrome.tabs.Tab} [tab] Tab where the click happened.
 * @returns {Promise<void>}
 */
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

/**
 * Send a start/append command to a tab, injecting the content scripts if the
 * tab does not answer.
 * The message is {cmd, text, settings, custom: false}. If the first send
 * fails, injects content/styles.css and the CONTENT_FILES scripts, waits 50 ms,
 * and sends once more. Failure of the injection or second send is logged with
 * console.warn and not thrown.
 * @param {number} tabId Target tab id.
 * @param {"start"|"append"} cmd Command name.
 * @param {string} text Text to read (not trimmed or checked here).
 * @param {object} settings Settings object from loadSettings().
 * @returns {Promise<void>} Never rejects.
 */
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

/**
 * Runtime message handler. Handles, by message shape:
 * - msg.raAudio (truthy): routes it with routeAudioCommand using the sender's
 *   tab id; returns false (no response).
 * - msg.cmd === "ra_test_ensure_offscreen": ensures the offscreen document,
 *   pings it, and responds {ok: true, ping} or {ok: false, error: string};
 *   returns true (async response).
 * - msg.cmd === "readaloud_test_trigger" from a tab sender: sends that tab a
 *   "start" command with msg.text and the current settings and responds
 *   {ok: true}; returns true.
 * Any other message is ignored (returns undefined).
 * @param {object} msg Incoming message.
 * @param {chrome.runtime.MessageSender} sender Sender info.
 * @param {function} sendResponse Response callback.
 * @returns {boolean|undefined} true when the response is sent asynchronously.
 */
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
/**
 * Port listener for SSE proxy connections (port name "readaloud-stream";
 * other names are ignored). On a message {cmd: "start", url, body} it first
 * posts {kind: "ack"}, then POSTs `body` to `url` (headers Content-Type
 * application/json, Accept text/event-stream) and streams the response.
 * Messages posted back: {kind: "error", message: "Server returned HTTP <status>"}
 * for a non-2xx status; {kind: "sse", event, data} per parsed event (CRLF
 * normalized to LF; events are separated by a blank line); {kind: "end"} when
 * the stream finishes; {kind: "error", message: "Server unreachable: ..."} on a
 * network error. Messages whose cmd is not "start" are ignored. When the port
 * disconnects the fetch is aborted and nothing more is posted (an abort is
 * not reported as an error).
 * @param {chrome.runtime.Port} port The connecting port.
 * @returns {void}
 */
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "readaloud-stream") return;

  const abortCtrl = new AbortController();
  let closed = false;
  /** Post to the port unless it has closed; errors from a dead port are swallowed.
   *  @param {object} msg Message to post. @returns {void} */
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

/**
 * Parse one Server-Sent Events block (the text between two blank lines).
 * Rules: lines are split on "\n"; a line starting with "event:" sets the event
 * name (value trimmed; default "message"); lines starting with "data:" are
 * trimmed and concatenated with no separator; other lines are ignored. The
 * data is parsed as JSON.
 * @param {string} chunk One event block, without the terminating blank line.
 * @returns {{event:string, data:any}} Always an object. data is the parsed
 *   JSON value, or null when there is no data text or it is not valid JSON.
 */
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
