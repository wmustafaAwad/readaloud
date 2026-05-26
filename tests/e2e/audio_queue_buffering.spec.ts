// Unit test for the AudioQueue's "playing time" semantics. Mounts the
// audio_queue.js module on an about:blank page, enqueues a single short
// buffer, then verifies that currentTime() stops advancing once that buffer
// has finished — i.e. during buffering.

import { test, expect, chromium } from "@playwright/test";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO = path.resolve(__dirname, "../..");
const AUDIO_QUEUE_JS = path.join(REPO, "extension/content/audio_queue.js");

test("AudioQueue: currentTime freezes once scheduled audio ends (buffering)", async () => {
  const browser = await chromium.launch({
    headless: false,
    args: ["--autoplay-policy=no-user-gesture-required"],
  });
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto("about:blank");
  await page.addScriptTag({ path: AUDIO_QUEUE_JS });

  const result = await page.evaluate(async () => {
    const Q = window.__ReadAloud.AudioQueue;
    const q = new Q();
    await q.start();

    const sr = 24000;
    const oneSec = new Float32Array(sr);
    // Quiet sine so the WAV isn't silent (some Chromium builds shortcut on
    // pure silence and emit ended near-instantly).
    for (let i = 0; i < oneSec.length; i++) oneSec[i] = 0.01 * Math.sin(i * 0.01);
    q.enqueueSentence(oneSec, sr, [{ text: "x", start: 0, end: 1 }], 0);

    // Sample 1: ~0.4 s in — playback is in flight.
    await new Promise((r) => setTimeout(r, 400));
    const t_during = q.currentTime();

    // Sample 2: well past audio end (~1.5 s real time). We have no more
    // sentences and stream isn't closed -> buffering. currentTime must clamp
    // to the buffer's media-duration (1.0 s).
    await new Promise((r) => setTimeout(r, 1100));
    const t_just_after = q.currentTime();
    const buffering1 = q.isBuffering();

    // Sample 3: even later. Must match sample 2 exactly.
    await new Promise((r) => setTimeout(r, 1200));
    const t_deep_buffer = q.currentTime();
    const buffering2 = q.isBuffering();

    return { t_during, t_just_after, t_deep_buffer, buffering1, buffering2 };
  });

  // Mid-playback, currentTime advances inside [0, 1).
  // HTMLAudioElement has ~100-200 ms of load latency before play actually
  // starts, so we use a generous lower bound.
  expect(result.t_during).toBeGreaterThan(0.05);
  expect(result.t_during).toBeLessThanOrEqual(1.0);

  // Past audio end with no more sentences, no end-of-stream -> buffering and
  // currentTime clamped at 1.0 (the buffer's duration).
  expect(result.buffering1).toBe(true);
  expect(result.buffering2).toBe(true);
  expect(result.t_just_after).toBeGreaterThan(0.95);
  expect(result.t_just_after).toBeLessThanOrEqual(1.05);
  // Frozen between the two samples.
  expect(Math.abs(result.t_deep_buffer - result.t_just_after)).toBeLessThan(0.05);

  await browser.close();
});
