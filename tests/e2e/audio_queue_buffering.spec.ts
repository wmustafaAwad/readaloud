// Unit test for the AudioQueue's "playing time" semantics. Mounts the
// audio_queue.js module on an about:blank page (no extension, no server),
// enqueues a single silent buffer, then verifies that currentTime() stops
// advancing once that buffer has finished — i.e. during buffering.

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

    // Enqueue exactly 1.0 s of silence at 24 kHz with a single "word" that
    // claims the whole second of timing.
    const sr = 24000;
    const oneSecondSilent = new Float32Array(sr);
    q.enqueueSentence(oneSecondSilent, sr, [{ text: "x", start: 0, end: 1 }], 0);

    // Sample 1: just before scheduled audio ends (~0.9 s in).
    await new Promise((r) => setTimeout(r, 900));
    const t_during = q.currentTime();

    // Sample 2: a bit after scheduled audio ends (~1.2 s in). Should still be
    // <= 1.0 s because the queue is buffering — nothing more was enqueued.
    await new Promise((r) => setTimeout(r, 300));
    const t_just_after = q.currentTime();

    // Sample 3: well into the buffering phase (~2.5 s in). Must equal t_just_after.
    await new Promise((r) => setTimeout(r, 1300));
    const t_deep_buffer = q.currentTime();

    // Also surface the ctx.currentTime so we can assert it kept ticking even
    // while currentTime() did not.
    const ctxTime = q.ctx.currentTime;
    q.stop();
    return { t_during, t_just_after, t_deep_buffer, ctxTime };
  });

  // While audio is still scheduled, time should be advancing.
  expect(result.t_during).toBeGreaterThan(0.5);
  expect(result.t_during).toBeLessThanOrEqual(1.0);

  // After the buffer ends, the display must clamp to ≤ 1.0 s …
  expect(result.t_just_after).toBeLessThanOrEqual(1.05);
  // … and stay there during continued buffering (within a tiny tolerance).
  expect(Math.abs(result.t_deep_buffer - result.t_just_after)).toBeLessThan(0.05);

  // Sanity check the underlying AudioContext clock kept advancing past 1 s,
  // so we know we're testing the clamp logic and not just a stopped context.
  expect(result.ctxTime).toBeGreaterThan(2.0);

  await browser.close();
});
