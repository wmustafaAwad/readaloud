// MP3 encoding for the Download feature. Encodes mono Float32 PCM to MP3 bytes
// using the vendored lamejs encoder (window.lamejs), which is injected on
// demand by the background service worker the first time Download is used.

(function () {
  const NS = (window.__ReadAloud ||= {});
  if (NS.encodeMp3) return;

  /** Encode mono Float32 PCM to MP3. Returns a Uint8Array of MP3 bytes.
   *  Requires window.lamejs to be present (lazy-injected on first download). */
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

  function floatTo16(f32) {
    const out = new Int16Array(f32.length);
    for (let i = 0; i < f32.length; i++) {
      const s = Math.max(-1, Math.min(1, f32[i]));
      out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return out;
  }
})();
