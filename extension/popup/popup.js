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
  "content/player.js",
  "content/content.js",
];
const STYLES_FILE = "content/styles.css";

const errEl  = document.getElementById("err");
const readBtn   = document.getElementById("read");
const customBtn = document.getElementById("custom-read");

function showError(msg) { errEl.hidden = false; errEl.textContent = msg; }
function clearError() { errEl.hidden = true; errEl.textContent = ""; }
function setBusy(busy, label) {
  readBtn.disabled = busy;
  customBtn.disabled = busy;
  if (busy && label) { readBtn.textContent = label; }
  if (!busy) {
    readBtn.textContent = "Read aloud";
    customBtn.textContent = "Custom read aloud…";
  }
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

async function sendStart(tabId, text, settings, custom) {
  const payload = { cmd: "start", text, settings, custom };
  try {
    await chrome.tabs.sendMessage(tabId, payload);
    return;
  } catch (e) {
    // Content script wasn't there yet — inject and retry once.
  }
  await ensureInjected(tabId);
  await chrome.tabs.sendMessage(tabId, payload);
}

readBtn.addEventListener("click", async () => {
  clearError();
  setBusy(true, "Working…");
  try {
    const tabId = await activeTabId();
    if (!tabId) { showError("No active tab."); return; }
    const text = await getActiveTabSelection(tabId);
    if (!text.trim()) {
      showError("No text selected. Select some text on the page first.");
      return;
    }
    const settings = await loadSettings();
    await sendStart(tabId, text, settings, /* custom */ false);
    window.close();
  } catch (e) {
    console.error("readaloud popup: read failed", e);
    showError("Could not start the read: " + (e?.message || e));
  } finally {
    setBusy(false);
  }
});

customBtn.addEventListener("click", async () => {
  clearError();
  setBusy(true, "Working…");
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

document.getElementById("open-options").addEventListener("click", (e) => {
  e.preventDefault();
  chrome.runtime.openOptionsPage();
});
