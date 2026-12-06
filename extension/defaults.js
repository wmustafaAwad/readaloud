/**
 * Shared settings defaults and storage helpers (ES module).
 *
 * Settings live as one object under the key "readaloud_settings" in
 * chrome.storage.local. DEFAULTS supplies every key; stored values override
 * them key by key (shallow), so a stored nested object such as word_highlight
 * replaces the default one entirely rather than being merged into it.
 */

/**
 * Default settings. Keys: word_highlight and full_highlight ({enabled:
 * boolean, color: CSS hex string, opacity: number 0-1}); keep_warm_minutes
 * (15); player_location ("up" or "below"; default "up"); num_initial_sentences
 * (3); voice ("af_heart"); model ("kokoro"); sentence_delimiter ("."),
 * max_sentence_word_count (50); server_url ("http://127.0.0.1:8788");
 * playback_speed (1.0) and playback_volume (1.0).
 * @type {object}
 */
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

/**
 * Read the saved settings merged over DEFAULTS.
 * @returns {Promise<object>} A new object: DEFAULTS with every top-level key
 *   present in the stored "readaloud_settings" object overriding it (shallow
 *   merge). If nothing is stored, a copy of DEFAULTS.
 */
export async function loadSettings() {
  const stored = await chrome.storage.local.get(["readaloud_settings"]);
  return { ...DEFAULTS, ...(stored.readaloud_settings || {}) };
}

/**
 * Save settings by merging a patch into the stored settings.
 * Only the stored object is merged (not DEFAULTS); patch keys replace stored
 * keys at the top level, other stored keys are kept.
 * @param {object} patch Top-level settings keys to set.
 * @returns {Promise<void>} Resolves when written.
 */
export async function saveSettings(patch) {
  const current =
    (await chrome.storage.local.get(["readaloud_settings"])).readaloud_settings || {};
  await chrome.storage.local.set({ readaloud_settings: { ...current, ...patch } });
}
