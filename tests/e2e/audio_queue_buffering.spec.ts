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
    // Poll a condition instead of sleeping a fixed wall-clock duration: real
    // <audio> playback lags the wall clock under CPU load, so "sleep N ms then
    // assume the audio reached state X" is the root cause of this test's
    // historical flakiness. We wait for the actual state transitions.
    // Throws on timeout (never returns false) so a state that never arrives
    // fails loudly at the real site instead of letting a later assertion pass
    // or fail confusingly 8 s downstream.
    const waitUntil = async (fn: () => boolean, label: string, timeoutMs = 8000, stepMs = 20) => {
      const t0 = performance.now();
      while (performance.now() - t0 < timeoutMs) {
        if (fn()) return;
        await new Promise((r) => setTimeout(r, stepMs));
      }
      throw new Error("waitUntil timed out: " + label);
    };

    const Q = window.__ReadAloud.AudioQueue;
    const q = new Q();
    await q.start();

    const sr = 24000;
    const oneSec = new Float32Array(sr);
    // Quiet sine so the WAV isn't silent (some Chromium builds shortcut on
    // pure silence and emit ended near-instantly).
    for (let i = 0; i < oneSec.length; i++) oneSec[i] = 0.01 * Math.sin(i * 0.01);
    q.enqueueSentence(oneSec, sr, [{ text: "x", start: 0, end: 1 }], 0);

    // Sample 1: as soon as playback actually advances (currentTime > 0), while
    // still inside the 1 s buffer and not yet buffering.
    await waitUntil(() => q.currentTime() > 0 && !q.isBuffering(), "playback advanced");
    const t_during = q.currentTime();
    const buffering_during = q.isBuffering();

    // Sample 2: wait until the single buffer has finished — with no more
    // sentences and the stream still open, the queue enters buffering and
    // currentTime clamps to the buffer's media-duration (1.0 s).
    await waitUntil(() => q.isBuffering(), "entered buffering");
    const t_just_after = q.currentTime();
    const buffering1 = q.isBuffering();

    // Sample 3: a beat later. In buffering the position is frozen.
    await new Promise((r) => setTimeout(r, 300));
    const t_deep_buffer = q.currentTime();
    const buffering2 = q.isBuffering();

    return { t_during, buffering_during, t_just_after, t_deep_buffer, buffering1, buffering2 };
  });

  // Mid-playback we were NOT yet buffering and the position was inside [0, 1].
  expect(result.buffering_during).toBe(false);
  expect(result.t_during).toBeGreaterThan(0);
  expect(result.t_during).toBeLessThanOrEqual(1.0);

  // Past audio end with no more sentences, no end-of-stream -> buffering and
  // currentTime clamped at 1.0 (the buffer's duration).
  expect(result.buffering1).toBe(true);
  expect(result.buffering2).toBe(true);
  expect(result.t_just_after).toBeGreaterThan(0.9);
  expect(result.t_just_after).toBeLessThanOrEqual(1.05);
  // Frozen between the two samples.
  expect(Math.abs(result.t_deep_buffer - result.t_just_after)).toBeLessThan(0.05);

  await browser.close();
});
