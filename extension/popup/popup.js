/**
 * Toolbar popup. Mirrors the right-click context menu so the extension is
 * usable on sites that override page-level context menus (Notion, Google
 * Docs, etc.).
 *
 * The popup does all the work itself: it does NOT bounce through the
 * background service worker. A popup is a transient context: as soon as
 * it closes, in-flight chrome.runtime messages can be dropped. So we
 * dispatch chrome.tabs.sendMessage / chrome.scripting.executeScript
 * directly from here, await each step, and only call window.close() after
 * the read has been successfully dispatched.
 *
 * Buttons: "read" (command "start"), "append" (command "append"),
 * "custom-read" (stores the selection as pending text and opens the options
 * page), "open-pdf" (opens the current .pdf tab in the ReadAloud viewer) and
 * "open-options" (opens the options page). Errors are shown in the element
 * with id "err".
 */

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

/** Show an error message in the error element. @param {string} msg Text to show. @returns {void} */
function showError(msg) { errEl.hidden = false; errEl.textContent = msg; }
/** Hide the error element and empty its text. @returns {void} */
function clearError() { errEl.hidden = true; errEl.textContent = ""; }
/** Enable or disable the read, append and custom buttons together.
 *  @param {boolean} busy true disables them, false enables them. @returns {void} */
function setBusy(busy) {
  readBtn.disabled = busy;
  appendBtn.disabled = busy;
  customBtn.disabled = busy;
}

/**
 * Get the id of the active tab in the current window.
 * @returns {Promise<number|undefined>} Tab id, or undefined if no tab is found.
 */
async function activeTabId() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab?.id;
}

/**
 * Get the selected text of a tab, looking in all its frames.
 * Frames are checked in the order returned; the first selection that is not
 * empty after trimming whitespace is returned (untrimmed, as selected).
 * @param {number} tabId Tab to inspect.
 * @returns {Promise<string>} The selection, or "" if no frame has a non-blank
 *   selection or the script cannot run (the failure is logged, not thrown).
 */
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

/**
 * Read saved settings merged over DEFAULTS (shallow merge; stored top-level
 * keys win). Same behaviour as loadSettings in ../defaults.js.
 * @returns {Promise<object>} Settings object.
 */
async function loadSettings() {
  const stored = await chrome.storage.local.get(["readaloud_settings"]);
  return { ...DEFAULTS, ...(stored.readaloud_settings || {}) };
}

/**
 * Inject the stylesheet and the content scripts into a tab.
 * A stylesheet failure is ignored. After the scripts are injected it waits
 * 60 ms for the message listener to register.
 * @param {number} tabId Target tab.
 * @returns {Promise<void>}
 * @throws Rethrows the error if script injection fails (also logged).
 */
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

/**
 * Send a command to a tab's content script, injecting the scripts and
 * retrying once if the first send fails.
 * The message is {cmd, text, settings, custom: false}.
 * @param {number} tabId Target tab.
 * @param {"start"|"append"} cmd Command name.
 * @param {string} text Text to read.
 * @param {object} settings Settings to send along.
 * @returns {Promise<void>}
 * @throws Rejects if injection or the second send fails.
 */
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

/**
 * Handle a read or append click.
 * Clears the error, disables the buttons, then: shows "No active tab." if
 * there is no tab id; shows "No text selected. Select some text on the page
 * first." if the selection is empty or only whitespace; otherwise sends the
 * selection with the saved settings and closes the popup. On failure shows
 * "Could not start the read: <message>" (or "Could not append the read: ..."
 * for cmd "append"). Buttons are re-enabled at the end in every case.
 * @param {"start"|"append"} cmd Command to dispatch.
 * @returns {Promise<void>} Never rejects.
 */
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

// Custom button: same checks as dispatchRead ("No active tab.", "No text
// selected. ..."), then store {text, tabId, ts} as "readaloud_pending" in
// session storage, open the options page and close the popup. On failure shows
// "Could not open settings: <message>".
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

// Open-PDF button: takes the active tab's url (or pendingUrl). Errors shown:
// unreadable/empty URL, or a URL not matching /\.pdf(\?|$)/i (case-insensitive
// ".pdf" at the end or before a "?"). Otherwise opens the PDF viewer in a new
// tab with the URL encoded in the "file" query parameter and closes the popup.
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
