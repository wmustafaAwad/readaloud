/**
 * MP3 encoding for the Download feature. Registers
 * `window.__ReadAloud.encodeMp3(float32, sampleRate, kbps)` (skipped if
 * already registered), which encodes mono Float32 PCM to MP3 bytes using the
 * vendored lamejs encoder (the global `lamejs`). The private helper floatTo16
 * converts samples to 16-bit integers first. The encoder must already be
 * loaded when encodeMp3 is called.
 */

(function () {
  const NS = (window.__ReadAloud ||= {});
  if (NS.encodeMp3) return;

  /**
   * Encode mono Float32 PCM to MP3.
   * The audio is converted to 16-bit, fed to the encoder in blocks of 1152
   * samples, flushed, and all non-empty output pieces are concatenated in
   * order. Empty input produces only whatever the encoder's flush returns.
   * @param {Float32Array} float32 Mono samples, nominal range -1..1 (values
   *   outside are clamped).
   * @param {number} sampleRate Sample rate in Hz, passed to the encoder.
   * @param {number} [kbps=128] Bit rate in kilobits per second; any falsy
   *   value (undefined, 0) becomes 128.
   * @returns {Uint8Array} MP3 file bytes.
   * @throws {Error} "lamejs not loaded" if `lamejs` or `lamejs.Mp3Encoder` is
   *   not defined.
   */
  NS.encodeMp3 = function (float32, sampleRate, kbps) {
    kbps = kbps || 128;
    if (typeof lamejs === "undefined" || !lamejs.Mp3Encoder) {
      throw new Error("lamejs not loaded");
    }
    const enc = new lamejs.Mp3Encoder(1, sampleRate, kbps);
    const int16 = floatTo16(float32);
    const BLOCK = 1152; // MP3 frame size
    const chunks = [];
    for (let i = 0; i < int16.length; i += BLOCK) {
      const mp3buf = enc.encodeBuffer(int16.subarray(i, i + BLOCK));
      if (mp3buf.length > 0) chunks.push(new Uint8Array(mp3buf));
    }
    const end = enc.flush();
    if (end.length > 0) chunks.push(new Uint8Array(end));

    let total = 0;
    for (const c of chunks) total += c.length;
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) { out.set(c, off); off += c.length; }
    return out;
  };

  /**
   * Convert float samples to signed 16-bit integers.
   * Each sample is clamped to [-1, 1]; negative values are multiplied by
   * 0x8000 (32768) and non-negative by 0x7fff (32767), then stored with
   * Int16Array truncation toward zero. -1 -> -32768, 1 -> 32767, 0 -> 0.
   * @param {Float32Array} f32 Input samples.
   * @returns {Int16Array} Same length as the input.
   */
  function floatTo16(f32) {
    const out = new Int16Array(f32.length);
    for (let i = 0; i < f32.length; i++) {
      const s = Math.max(-1, Math.min(1, f32[i]));
      out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return out;
  }
})();
