// Toolbar popup. Mirrors the right-click context menu so the extension is
// usable on sites that override the page-level context menu (Notion, Google
// Docs, etc.).

const errEl = document.getElementById("err");
function showError(msg) {
  errEl.hidden = false;
  errEl.textContent = msg;
}

async function activeTabId() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab?.id;
}

async function getActiveTabSelection(tabId) {
  // chrome.scripting.executeScript returns one result per frame; we want the
  // first non-empty one (selections usually live in the top frame).
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => window.getSelection()?.toString() || "",
    });
    for (const r of results || []) {
      if (r?.result && r.result.trim()) return r.result;
    }
  } catch (e) {
    console.warn("readaloud popup: executeScript failed", e);
  }
  return "";
}

document.getElementById("read").addEventListener("click", async () => {
  errEl.hidden = true;
  const tabId = await activeTabId();
  if (!tabId) { showError("No active tab."); return; }
  const text = await getActiveTabSelection(tabId);
  if (!text.trim()) {
    showError("No text selected. Select some text on the page first.");
    return;
  }
  // Delegate to background so it can auto-inject content scripts if the tab
  // predates the extension load.
  await chrome.runtime.sendMessage({
    cmd: "popup_start_read",
    text,
    tabId,
    custom: false,
  });
  window.close();
});

document.getElementById("custom-read").addEventListener("click", async () => {
  errEl.hidden = true;
  const tabId = await activeTabId();
  if (!tabId) { showError("No active tab."); return; }
  const text = await getActiveTabSelection(tabId);
  if (!text.trim()) {
    showError("No text selected. Select some text on the page first.");
    return;
  }
  await chrome.runtime.sendMessage({
    cmd: "popup_start_read",
    text,
    tabId,
    custom: true,
  });
  window.close();
});

document.getElementById("open-options").addEventListener("click", (e) => {
  e.preventDefault();
  chrome.runtime.openOptionsPage();
});
