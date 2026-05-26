import { DEFAULTS, loadSettings, saveSettings } from "../defaults.js";

async function refreshVoices(serverUrl) {
  const sel = document.getElementById("voice");
  try {
    const r = await fetch(`${serverUrl}/voices`);
    const data = await r.json();
    sel.innerHTML = "";
    for (const v of data.kokoro || []) {
      const opt = document.createElement("option");
      opt.value = v;
      opt.textContent = v;
      sel.appendChild(opt);
    }
  } catch {
    // Server might not be running; leave the dropdown alone.
  }
}

async function loadIntoForm() {
  const s = await loadSettings();
  document.getElementById("word_enabled").checked = s.word_highlight.enabled;
  document.getElementById("word_color").value     = s.word_highlight.color;
  document.getElementById("word_opacity").value   = s.word_highlight.opacity;
  document.getElementById("full_enabled").checked = s.full_highlight.enabled;
  document.getElementById("full_color").value     = s.full_highlight.color;
  document.getElementById("full_opacity").value   = s.full_highlight.opacity;
  document.getElementById("player_location").value = s.player_location;
  document.getElementById("num_initial").value     = s.num_initial_sentences;
  document.getElementById("model").value           = s.model;
  document.getElementById("keep_warm").value       = s.keep_warm_minutes;
  document.getElementById("server_url").value      = s.server_url;
  document.getElementById("delim").value           = s.sentence_delimiter;
  document.getElementById("max_words").value       = s.max_sentence_word_count;
  await refreshVoices(s.server_url);
  document.getElementById("voice").value = s.voice;
}

async function save() {
  const patch = {
    word_highlight: {
      enabled: document.getElementById("word_enabled").checked,
      color:   document.getElementById("word_color").value,
      opacity: parseFloat(document.getElementById("word_opacity").value),
    },
    full_highlight: {
      enabled: document.getElementById("full_enabled").checked,
      color:   document.getElementById("full_color").value,
      opacity: parseFloat(document.getElementById("full_opacity").value),
    },
    player_location: document.getElementById("player_location").value,
    num_initial_sentences: parseInt(document.getElementById("num_initial").value, 10),
    model: document.getElementById("model").value,
    voice: document.getElementById("voice").value,
    keep_warm_minutes: parseInt(document.getElementById("keep_warm").value, 10),
    server_url: document.getElementById("server_url").value,
    sentence_delimiter: document.getElementById("delim").value,
    max_sentence_word_count: parseInt(document.getElementById("max_words").value, 10),
  };
  await saveSettings(patch);
  const msg = document.getElementById("saved-msg");
  msg.hidden = false;
  setTimeout(() => (msg.hidden = true), 1500);
}

document.getElementById("save").addEventListener("click", save);
document.getElementById("reset").addEventListener("click", async () => {
  await chrome.storage.local.set({ readaloud_settings: { ...DEFAULTS } });
  await loadIntoForm();
});
document.getElementById("server_url").addEventListener("change", (e) =>
  refreshVoices(e.target.value)
);

// "Custom read aloud" stashes the selected text + tab id; if present, offer
// a "Read this now" button at the top of the options form.
async function wirePendingBanner() {
  const stash = await chrome.storage.session.get(["readaloud_pending"]);
  const pending = stash.readaloud_pending;
  if (!pending) return;
  if (Date.now() - pending.ts > 5 * 60 * 1000) {
    await chrome.storage.session.remove("readaloud_pending");
    return;
  }
  document.getElementById("pending-box").hidden = false;
  document.getElementById("pending-preview").textContent =
    pending.text.length > 200 ? pending.text.slice(0, 200) + "…" : pending.text;
  document.getElementById("pending-read").addEventListener("click", async () => {
    const settings = await loadSettings();
    try {
      await chrome.tabs.sendMessage(pending.tabId, {
        cmd: "start",
        text: pending.text,
        settings,
        custom: true,
      });
      await chrome.storage.session.remove("readaloud_pending");
      window.close();
    } catch (e) {
      alert(
        "Couldn't reach that tab. It may have been closed or navigated. Re-select the text on the page and right-click → ReadAloud → Read aloud."
      );
    }
  });
}

loadIntoForm();
wirePendingBanner();
