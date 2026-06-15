// Offscreen audio host. Receives commands relayed by the service worker and
// plays audio via the AudioQueue engine in the extension origin. Full command
// handling is added in a later task; this skeleton answers a readiness ping so
// the SW can confirm the document is live.
(function () {
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg && msg.type === "ra-offscreen:ping") {
      sendResponse({ ok: true });
      return true;
    }
    return false;
  });
})();
