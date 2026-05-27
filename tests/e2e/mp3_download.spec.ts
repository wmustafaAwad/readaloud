// MP3 encoder (mp3.js + vendored lamejs) unit tests, and AudioQueue download
// plumbing (getAllSamples). The MP3 output must begin with a valid frame sync
// (0xFF 0xEx) and be non-trivially sized.

import { test, expect, chromium } from "@playwright/test";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO = path.resolve(__dirname, "../..");
const LAME_JS = path.join(REPO, "extension/vendor/lame.min.js");
const MP3_JS = path.join(REPO, "extension/content/mp3.js");
const AUDIO_QUEUE_JS = path.join(REPO, "extension/content/audio_queue.js");

test("encodeMp3 produces a valid MP3 stream from PCM", async () => {
  const browser = await chromium.launch({ headless: false });
  const page = await (await browser.newContext()).newPage();
  await page.goto("about:blank");
  await page.addScriptTag({ path: LAME_JS });
  await page.addScriptTag({ path: MP3_JS });

  const r = await page.evaluate(() => {
    const sr = 24000;
    const n = Math.floor(sr * 0.25); // 0.25 s
    const pcm = new Float32Array(n);
    for (let i = 0; i < n; i++) pcm[i] = 0.2 * Math.sin((2 * Math.PI * 440 * i) / sr);
    const mp3 = window.__ReadAloud.encodeMp3(pcm, sr);
    return { len: mp3.length, b0: mp3[0], b1: mp3[1] };
  });

  expect(r.len).toBeGreaterThan(200);
  expect(r.b0).toBe(0xff);              // MP3 frame sync byte 1
  expect(r.b1 & 0xe0).toBe(0xe0);       // frame sync byte 2 (top 3 bits set)
  await browser.close();
});

test("encodeMp3 throws a clear error when lamejs is absent", async () => {
  const browser = await chromium.launch({ headless: false });
  const page = await (await browser.newContext()).newPage();
  await page.goto("about:blank");
  await page.addScriptTag({ path: MP3_JS }); // NOT loading lamejs

  const msg = await page.evaluate(() => {
    try {
      window.__ReadAloud.encodeMp3(new Float32Array(1000), 24000);
      return "no error";
    } catch (e) {
      return (e && e.message) || String(e);
    }
  });
  expect(msg).toContain("lamejs not loaded");
  await browser.close();
});

test("AudioQueue.getAllSamples concatenates retained PCM in buffer order", async () => {
  const browser = await chromium.launch({
    headless: false,
    args: ["--autoplay-policy=no-user-gesture-required"],
  });
  const page = await (await browser.newContext()).newPage();
  await page.goto("about:blank");
  await page.addScriptTag({ path: AUDIO_QUEUE_JS });

  const r = await page.evaluate(async () => {
    const q = new window.__ReadAloud.AudioQueue();
    await q.start();
    const sr = 24000;
    // Three blocks of distinct constant values so we can verify order.
    const mk = (val: number, len: number) => {
      const a = new Float32Array(len);
      a.fill(val);
      return a;
    };
    q.enqueueSentence(mk(0.1, 100), sr, [], 0);
    q.enqueueSentence(mk(0.2, 200), sr, [], 1);
    q.enqueueSentence(mk(0.3, 300), sr, [], 2);

    const { samples, sampleRate } = q.getAllSamples();
    return {
      sampleRate,
      total: samples.length,
      first: samples[0],
      atBlock2: samples[100],
      atBlock3: samples[300],
      hasMedia: q.hasMedia(),
    };
  });

  expect(r.sampleRate).toBe(24000);
  expect(r.total).toBe(600);                 // 100 + 200 + 300, in order
  expect(r.first).toBeCloseTo(0.1, 5);
  expect(r.atBlock2).toBeCloseTo(0.2, 5);
  expect(r.atBlock3).toBeCloseTo(0.3, 5);
  expect(r.hasMedia).toBe(true);
  await browser.close();
});
