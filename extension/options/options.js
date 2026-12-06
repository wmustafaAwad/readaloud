/**
 * Options page script. Shows every saved setting in the form (ids: word_enabled,
 * word_color, word_opacity, full_enabled, full_color, full_opacity,
 * player_location, num_initial, model, voice, keep_warm, server_url, delim,
 * max_words), saves it on "Save", resets to DEFAULTS on "Reset", refreshes the
 * voice list from the server when the server URL changes, and, when the
 * "Custom read aloud" action left a pending text (key "readaloud_pending" in
 * session storage), shows a box to read that text now with the form's saved
 * settings. Runs `loadIntoForm` and `wirePendingBanner` on load.
 */

import { DEFAULTS, loadSettings, saveSettings } from "../defaults.js";

/**
 * Fill the voice dropdown from the server's voice list.
 * Requests `<serverUrl>/voices` and replaces the dropdown's options with one
 * option per name in the response's "kokoro" array (an absent array gives an
 * empty dropdown). Any failure (network, bad JSON) is ignored and leaves the
 * dropdown unchanged.
 * @param {string} serverUrl Base URL of the TTS server, no trailing slash
 *   expected (e.g. "http://127.0.0.1:8788").
 * @returns {Promise<void>} Never rejects.
 */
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

/**
 * Fill the form from the saved settings (defaults for missing keys), then load
 * the voice list and select the saved voice.
 * @returns {Promise<void>}
 */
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

/**
 * Read the form, save it, and flash the "saved" message for 1500 ms.
 * Opacities are read with parseFloat, integer fields (num_initial_sentences,
 * keep_warm_minutes, max_sentence_word_count) with parseInt base 10; an empty
 * or non-numeric field therefore gives NaN. No range checking is done. Text
 * fields are saved exactly as typed.
 * @returns {Promise<void>}
 */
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
// Reset button: overwrite the stored settings with a copy of DEFAULTS and
// reload the form.
document.getElementById("reset").addEventListener("click", async () => {
  await chrome.storage.local.set({ readaloud_settings: { ...DEFAULTS } });
  await loadIntoForm();
});
document.getElementById("server_url").addEventListener("change", (e) =>
  refreshVoices(e.target.value)
);

/**
 * Show the "read this now" box for a pending "Custom read aloud" text.
 * Reads "readaloud_pending" ({text, tabId, ts}) from session storage. Does
 * nothing if absent. If it is older than 5 minutes (more than 300000 ms) it is
 * removed and nothing is shown. Otherwise the box is shown with a preview of
 * the text (the first 200 characters plus "…" when the text is longer than
 * 200 characters). Clicking the read button sends that tab
 * {cmd: "start", text, settings (current saved), custom: true}; on success the
 * pending entry is removed and the window closes; on failure an alert
 * explains the tab could not be reached.
 * @returns {Promise<void>}
 */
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
