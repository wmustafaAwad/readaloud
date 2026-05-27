// Toolbar popup. Mirrors the right-click context menu so the extension is
// usable on sites that override page-level context menus (Notion, Google
// Docs, etc.).
//
// The popup does all the work itself — it does NOT bounce through the
// background service worker. A popup is a transient context: as soon as
// it closes, in-flight chrome.runtime messages can be dropped. So we
// dispatch chrome.tabs.sendMessage / chrome.scripting.executeScript
// directly from here, await each step, and only call window.close() after
// the read has been successfully dispatched.

import { DEFAULTS } from "../defaults.js";

const CONTENT_FILES = [
  "content/highlighter.js",
  "content/audio_queue.js",
  "content/mp3.js",
  "content/player.js",
  "content/content.js",
];
const STYLES_FILE = "content/styles.css";

const errEl     = document.getElementById("err");
const readBtn   = document.getElementById("read");
const appendBtn = document.getElementById("append");
const customBtn = document.getElementById("custom-read");

function showError(msg) { errEl.hidden = false; errEl.textContent = msg; }
function clearError() { errEl.hidden = true; errEl.textContent = ""; }
function setBusy(busy) {
  readBtn.disabled = busy;
  appendBtn.disabled = busy;
  customBtn.disabled = busy;
}

async function activeTabId() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab?.id;
}

async function getActiveTabSelection(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => window.getSelection()?.toString() || "",
    });
    for (const r of results || []) {
      if (r?.result && r.result.trim()) return r.result;
    }
  } catch (e) {
    console.warn("readaloud popup: executeScript get-selection failed", e);
  }
  return "";
}

async function loadSettings() {
  const stored = await chrome.storage.local.get(["readaloud_settings"]);
  return { ...DEFAULTS, ...(stored.readaloud_settings || {}) };
}

async function ensureInjected(tabId) {
  try {
    await chrome.scripting.insertCSS({ target: { tabId }, files: [STYLES_FILE] });
  } catch (e) { /* may already be present */ }
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: CONTENT_FILES });
  } catch (e) {
    console.warn("readaloud popup: executeScript inject failed", e);
    throw e;
  }
  // Give the content-script onMessage listener a tick to register.
  await new Promise((r) => setTimeout(r, 60));
}

async function sendCmd(tabId, cmd, text, settings) {
  const payload = { cmd, text, settings, custom: false };
  try {
    await chrome.tabs.sendMessage(tabId, payload);
    return;
  } catch (e) {
    // Content script wasn't there yet — inject and retry once.
  }
  await ensureInjected(tabId);
  await chrome.tabs.sendMessage(tabId, payload);
}

async function dispatchRead(cmd) {
  clearError();
  setBusy(true);
  try {
    const tabId = await activeTabId();
    if (!tabId) { showError("No active tab."); return; }
    const text = await getActiveTabSelection(tabId);
    if (!text.trim()) {
      showError("No text selected. Select some text on the page first.");
      return;
    }
    const settings = await loadSettings();
    await sendCmd(tabId, cmd, text, settings);
    window.close();
  } catch (e) {
    console.error("readaloud popup: " + cmd + " failed", e);
    showError("Could not " + (cmd === "append" ? "append" : "start") + " the read: " + (e?.message || e));
  } finally {
    setBusy(false);
  }
}

readBtn.addEventListener("click", () => dispatchRead("start"));
appendBtn.addEventListener("click", () => dispatchRead("append"));

customBtn.addEventListener("click", async () => {
  clearError();
  setBusy(true);
  try {
    const tabId = await activeTabId();
    if (!tabId) { showError("No active tab."); return; }
    const text = await getActiveTabSelection(tabId);
    if (!text.trim()) {
      showError("No text selected. Select some text on the page first.");
      return;
    }
    await chrome.storage.session.set({
      readaloud_pending: { text, tabId, ts: Date.now() },
    });
    await chrome.runtime.openOptionsPage();
    window.close();
  } catch (e) {
    console.error("readaloud popup: custom failed", e);
    showError("Could not open settings: " + (e?.message || e));
  } finally {
    setBusy(false);
  }
});

document.getElementById("open-pdf").addEventListener("click", async () => {
  clearError();
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const url = tab?.url || tab?.pendingUrl || "";
  if (!url) {
    // tab.url is hidden for file:// tabs unless file access is granted.
    showError("Can't read this tab's URL. For local PDFs, enable “Allow access to file URLs” for ReadAloud at chrome://extensions, then reopen.");
    return;
  }
  if (!/\.pdf(\?|$)/i.test(url)) {
    showError("This tab doesn't look like a PDF. Open a .pdf first.");
    return;
  }
  const viewer = chrome.runtime.getURL("pdfviewer/viewer.html") + "?file=" + encodeURIComponent(url);
  await chrome.tabs.create({ url: viewer });
  window.close();
});

document.getElementById("open-options").addEventListener("click", (e) => {
  e.preventDefault();
  chrome.runtime.openOptionsPage();
});
