export const DEFAULTS = {
  word_highlight:  { enabled: true,  color: "#fff176", opacity: 0.8 },
  full_highlight:  { enabled: false, color: "#b3e5fc", opacity: 0.25 },
  keep_warm_minutes: 15,
  player_location: "up",          // "up" | "below"
  num_initial_sentences: 3,
  voice: "af_heart",
  model: "kokoro",
  sentence_delimiter: ".",
  max_sentence_word_count: 50,
  server_url: "http://127.0.0.1:8788",
  // Runtime playback preferences. Persisted across reads — whenever the user
  // adjusts the speed dropdown or volume slider in the player, content.js
  // writes the new value here so the next read starts with the same settings.
  playback_speed: 1.0,
  playback_volume: 1.0,
};

export async function loadSettings() {
  const stored = await chrome.storage.local.get(["readaloud_settings"]);
  return { ...DEFAULTS, ...(stored.readaloud_settings || {}) };
}

export async function saveSettings(patch) {
  const current =
    (await chrome.storage.local.get(["readaloud_settings"])).readaloud_settings || {};
  await chrome.storage.local.set({ readaloud_settings: { ...current, ...patch } });
}
