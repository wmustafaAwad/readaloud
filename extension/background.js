// MV3 service worker: context menu + message broker for content scripts.

import { loadSettings } from "./defaults.js";

const MENU_PARENT = "readaloud_parent";
const MENU_READ = "readaloud_read";
const MENU_CUSTOM = "readaloud_custom";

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
    id: MENU_CUSTOM,
    parentId: MENU_PARENT,
    title: "Custom read aloud",
    contexts: ["selection"],
  });
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (!tab?.id || !info.selectionText) return;
  const settings = await loadSettings();
  const custom = info.menuItemId === MENU_CUSTOM;
  try {
    await chrome.tabs.sendMessage(tab.id, {
      cmd: "start",
      text: info.selectionText,
      settings,
      custom,
    });
  } catch (e) {
    console.warn("readaloud: failed to message content script", e);
  }
});

// Test hook (Playwright): trigger read-aloud without the OS context menu.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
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
    return true; // async response
  }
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
