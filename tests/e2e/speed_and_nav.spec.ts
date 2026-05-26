// AudioQueue speed control + sentence navigation.
//
// New semantics (HTMLAudioElement backend):
//   - currentTime() = media-position (rate-independent buffer-seconds).
//     Drops on prev, rises on next. Unchanged by speed change.
//   - totalScheduledDuration() = sum of generated buffer durations
//     (rate-independent). Unchanged by speed change, unchanged by prev/next.
//   - Wall-clock playback time DOES change with speed (observable via the
//     'ended' event firing).
//
// Speed change should also preserve pitch (we use HTMLAudioElement, which
// has preservesPitch=true by default — not directly testable here, but we
// assert playbackRate threads through correctly).

import { test, expect, chromium } from "@playwright/test";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO = path.resolve(__dirname, "../..");
const AUDIO_QUEUE_JS = path.join(REPO, "extension/content/audio_queue.js");

async function newQueuePage() {
  const browser = await chromium.launch({
    headless: false,
    args: ["--autoplay-policy=no-user-gesture-required"],
  });
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto("about:blank");
  await page.addScriptTag({ path: AUDIO_QUEUE_JS });
  return { browser, page };
}

test("totalScheduledDuration is rate-independent (the user-visible total)", async () => {
  const { browser, page } = await newQueuePage();
  const result = await page.evaluate(async () => {
    const Q = window.__ReadAloud.AudioQueue;
    const q = new Q();
    await q.start();
    const sr = 24000;
    const oneSec = new Float32Array(sr);
    q.enqueueSentence(oneSec, sr, [{ text: "x", start: 0, end: 1 }], 0);
    const at1x = q.totalScheduledDuration();
    q.setSpeed(2.0);
    const at2x = q.totalScheduledDuration();
    q.setSpeed(0.5);
    const at_half = q.totalScheduledDuration();
    return { at1x, at2x, at_half, rate: q.playbackRate };
  });
  expect(result.at1x).toBeCloseTo(1.0, 1);
  expect(result.at2x).toBeCloseTo(1.0, 1);
  expect(result.at_half).toBeCloseTo(1.0, 1);
  expect(result.rate).toBe(0.5);
  await browser.close();
});

test("setSpeed(2.0): wall-clock time to finish 2s of audio is ~1s", async () => {
  const { browser, page } = await newQueuePage();
  const result = await page.evaluate(async () => {
    const Q = window.__ReadAloud.AudioQueue;
    const q = new Q();
    await q.start();
    const sr = 24000;
    const twoSec = new Float32Array(sr * 2);
    // Fill with a quiet sine so the WAV isn't pure silence (some browsers
    // shortcut silent media); use a low amplitude so the test stays quiet.
    for (let i = 0; i < twoSec.length; i++) twoSec[i] = 0.01 * Math.sin(i * 0.01);
    q.setSpeed(2.0);
    q.enqueueSentence(twoSec, sr, [{ text: "x", start: 0, end: 2 }], 0);
    q.markEndOfStream();

    const t0 = performance.now();
    await new Promise((resolve) => {
      const check = () => {
        if (q.isFinished()) resolve(null);
        else requestAnimationFrame(check);
      };
      check();
    });
    return { elapsed: (performance.now() - t0) / 1000, total: q.totalScheduledDuration() };
  });
  // Audio is 2s long; at 2x it should play in ~1s wall time.
  expect(result.elapsed).toBeGreaterThan(0.8);
  expect(result.elapsed).toBeLessThan(1.4);
  // Total display stays at 2s (media-time, rate-independent).
  expect(result.total).toBeCloseTo(2.0, 1);
  await browser.close();
});

test("nextSentence: currentTime jumps UP to the start of the next buffer", async () => {
  const { browser, page } = await newQueuePage();
  const result = await page.evaluate(async () => {
    const Q = window.__ReadAloud.AudioQueue;
    const q = new Q();
    await q.start();
    const sr = 24000;
    const onesec = () => new Float32Array(sr);
    q.enqueueSentence(onesec(), sr, [{ text: "a", start: 0, end: 1 }], 0);
    q.enqueueSentence(onesec(), sr, [{ text: "b", start: 0, end: 1 }], 1);
    q.enqueueSentence(onesec(), sr, [{ text: "c", start: 0, end: 1 }], 2);

    await new Promise((r) => setTimeout(r, 400)); // give HTMLAudio time to start
    const before = q.currentTime();
    q.nextSentence();
    await new Promise((r) => setTimeout(r, 100));
    const after = q.currentTime();
    return { before, after };
  });
  // Before: inside sentence 0. After: at/near start of sentence 1 (~1.0).
  expect(result.before).toBeGreaterThan(0);
  expect(result.before).toBeLessThan(0.95);
  expect(result.after).toBeGreaterThan(0.95);
  expect(result.after).toBeLessThan(1.4);
  await browser.close();
});

test("prevSentence: currentTime jumps DOWN to the start of the previous buffer", async () => {
  const { browser, page } = await newQueuePage();
  const result = await page.evaluate(async () => {
    const Q = window.__ReadAloud.AudioQueue;
    const q = new Q();
    await q.start();
    const sr = 24000;
    const onesec = () => new Float32Array(sr);
    q.enqueueSentence(onesec(), sr, [{ text: "a", start: 0, end: 1 }], 0);
    q.enqueueSentence(onesec(), sr, [{ text: "b", start: 0, end: 1 }], 1);
    q.enqueueSentence(onesec(), sr, [{ text: "c", start: 0, end: 1 }], 2);

    // Skip to sentence 2, give HTMLAudioElement time to load + start.
    q.nextSentence();
    q.nextSentence();
    await new Promise((r) => setTimeout(r, 300));
    const before = q.currentTime(); // ≈ 2.0 + small offset, inside sentence 2

    // small elapsed (<0.5 s) inside sentence 2 and not a rapid repeat -> jump
    // to the start of sentence 1 (~1.0).
    q.prevSentence();
    await new Promise((r) => setTimeout(r, 100));
    const afterFirst = q.currentTime();

    return { before, afterFirst };
  });
  expect(result.before).toBeGreaterThan(1.95);
  expect(result.before).toBeLessThan(2.6);
  expect(result.afterFirst).toBeGreaterThan(0.95);
  expect(result.afterFirst).toBeLessThan(1.4);
  await browser.close();
});

test("prevSentence double-click (slow) still walks back through sentences", async () => {
  // Regression test for the case where after the first prev (which restarts
  // the current sentence) the user clicks again ~700 ms later — that second
  // click is more than 0.5 s of elapsed playback into the restarted sentence,
  // but the wall-clock gap is short enough that the user clearly meant "keep
  // going back". The PREV_DOUBLECLICK_MS window in AudioQueue covers this.
  const { browser, page } = await newQueuePage();
  const result = await page.evaluate(async () => {
    const Q = window.__ReadAloud.AudioQueue;
    const q = new Q();
    await q.start();
    const sr = 24000;
    const onesec = () => new Float32Array(sr);
    q.enqueueSentence(onesec(), sr, [{ text: "a", start: 0, end: 1 }], 0);
    q.enqueueSentence(onesec(), sr, [{ text: "b", start: 0, end: 1 }], 1);
    q.enqueueSentence(onesec(), sr, [{ text: "c", start: 0, end: 1 }], 2);

    q.nextSentence();
    q.nextSentence();              // current = sentence 2
    await new Promise((r) => setTimeout(r, 800));  // 0.8 s into sentence 2

    // First prev: elapsedInCurrent (0.8 s) > 0.5 s -> restart sentence 2.
    q.prevSentence();
    const afterFirst = q.currentTime();

    // Wait 700 ms, which is < 1.5 s window but > 0.5 s of elapsed playback
    // back into sentence 2.
    await new Promise((r) => setTimeout(r, 700));

    // Second prev: should go to sentence 1 (not stay on 2) because the wall-
    // clock gap is within PREV_DOUBLECLICK_MS.
    q.prevSentence();
    await new Promise((r) => setTimeout(r, 50));
    const afterSecond = q.currentTime();
    return { afterFirst, afterSecond };
  });
  // After first prev: at start of sentence 2 (~2.0).
  expect(result.afterFirst).toBeGreaterThan(1.95);
  expect(result.afterFirst).toBeLessThan(2.3);
  // After second prev (within PREV_DOUBLECLICK_MS): at start of sentence 1 (~1.0).
  expect(result.afterSecond).toBeGreaterThan(0.95);
  expect(result.afterSecond).toBeLessThan(1.3);
  await browser.close();
});

test("setSpeed does NOT change media position or total — only wall-clock rate", async () => {
  // The user's spec: prev/next/speed should not perturb the total displayed
  // length, and currentTime should remain a media-position.
  const { browser, page } = await newQueuePage();
  const result = await page.evaluate(async () => {
    const Q = window.__ReadAloud.AudioQueue;
    const q = new Q();
    await q.start();
    const sr = 24000;
    const audio = new Float32Array(sr * 2);
    for (let i = 0; i < audio.length; i++) audio[i] = 0.01 * Math.sin(i * 0.01);
    q.enqueueSentence(audio, sr, [{ text: "x", start: 0, end: 2 }], 0);

    await new Promise((r) => setTimeout(r, 400)); // ~0.4 s into the 2 s clip
    const posBefore   = q.currentTime();
    const totalBefore = q.totalScheduledDuration();

    q.setSpeed(2.0);
    // Position and total should NOT jump — playback just gets twice as fast.
    const posAfter   = q.currentTime();
    const totalAfter = q.totalScheduledDuration();
    return { posBefore, posAfter, totalBefore, totalAfter };
  });
  // Position must not jump.
  expect(Math.abs(result.posAfter - result.posBefore)).toBeLessThan(0.1);
  // Total must not change.
  expect(result.totalBefore).toBeCloseTo(result.totalAfter, 2);
  expect(result.totalBefore).toBeCloseTo(2.0, 1);
  await browser.close();
});
