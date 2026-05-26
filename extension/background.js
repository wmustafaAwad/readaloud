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

  if (info.menuItemId === MENU_CUSTOM) {
    // Stash the pending text so the options page can offer "Read with these settings now"
    await chrome.storage.session.set({
      readaloud_pending: { text: info.selectionText, tabId: tab.id, ts: Date.now() },
    });
    await chrome.runtime.openOptionsPage();
    return;
  }

  const settings = await loadSettings();
  await sendStartToTab(tab.id, info.selectionText, settings);
});

/** Send the start message, auto-injecting content scripts if the tab doesn't have them yet. */
async function sendStartToTab(tabId, text, settings) {
  const payload = { cmd: "start", text, settings, custom: false };
  try {
    await chrome.tabs.sendMessage(tabId, payload);
    return;
  } catch (e) {
    // Tab predates the extension load / reload — inject now and retry once.
    console.info("readaloud: injecting content scripts on demand");
  }
  try {
    await chrome.scripting.insertCSS({ target: { tabId }, files: ["content/styles.css"] });
    await chrome.scripting.executeScript({
      target: { tabId },
      files: [
        "content/highlighter.js",
        "content/audio_queue.js",
        "content/player.js",
        "content/content.js",
      ],
    });
    // Give the listener a tick to register before we send the message.
    await new Promise((r) => setTimeout(r, 50));
    await chrome.tabs.sendMessage(tabId, payload);
  } catch (err) {
    console.warn("readaloud: could not inject into tab", err);
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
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

  // Toolbar popup → start a read, OR open the custom-settings page with the
  // selected text stashed. Mirrors the right-click context-menu flow.
  if (msg?.cmd === "popup_start_read" && msg.tabId) {
    (async () => {
      if (msg.custom) {
        await chrome.storage.session.set({
          readaloud_pending: { text: msg.text, tabId: msg.tabId, ts: Date.now() },
        });
        await chrome.runtime.openOptionsPage();
      } else {
        const settings = await loadSettings();
        await sendStartToTab(msg.tabId, msg.text, settings);
      }
      sendResponse({ ok: true });
    })();
    return true;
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
