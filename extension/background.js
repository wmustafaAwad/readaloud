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
