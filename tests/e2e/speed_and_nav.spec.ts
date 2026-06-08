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
  // Poll a condition rather than sleeping a fixed wall-clock duration: real
  // <audio> playback lags the wall clock under CPU load, so "sleep N ms then
  // assume the audio reached position X" is what made these tests flaky.
  await page.addInitScript(() => {
    // Throws on timeout (never returns false) so a state that never arrives
    // fails loudly at the real site, instead of letting a later numeric
    // assertion pass vacuously or fail confusingly ~8 s downstream.
    (window as any).waitUntil = async (
      fn: () => boolean,
      label: string,
      timeoutMs = 8000,
      stepMs = 20
    ) => {
      const t0 = performance.now();
      while (performance.now() - t0 < timeoutMs) {
        if (fn()) return;
        await new Promise((r) => setTimeout(r, stepMs));
      }
      throw new Error("waitUntil timed out: " + label);
    };
  });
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

test("setSpeed(2.0) roughly halves wall-clock playback time vs 1x (rate-independent total)", async () => {
  const { browser, page } = await newQueuePage();
  const result = await page.evaluate(async () => {
    const Q = window.__ReadAloud.AudioQueue;
    const waitUntil = (window as any).waitUntil;

    // Play the SAME 2 s clip at a given rate and return the wall-clock span
    // from actual playback start to finish. Detection is via a 20 ms poll
    // (waitUntil), not requestAnimationFrame — rAF gets throttled to a few fps
    // under load, which is what inflated the old absolute measurement.
    const playAt = async (rate: number) => {
      const q = new Q();
      await q.start();
      const sr = 24000;
      const twoSec = new Float32Array(sr * 2);
      for (let i = 0; i < twoSec.length; i++) twoSec[i] = 0.01 * Math.sin(i * 0.01);
      q.setSpeed(rate);
      q.enqueueSentence(twoSec, sr, [{ text: "x", start: 0, end: 2 }], 0);
      q.markEndOfStream();
      await waitUntil(() => q.currentTime() > 0, "rate " + rate + ": playback started");
      const t0 = performance.now();
      await waitUntil(() => q.isFinished(), "rate " + rate + ": finished", 20000);
      const elapsed = (performance.now() - t0) / 1000;
      const total = q.totalScheduledDuration();
      q.stop();
      return { elapsed, total };
    };

    const oneX = await playAt(1.0);
    const twoX = await playAt(2.0);
    return { oneX, twoX, ratio: oneX.elapsed / twoX.elapsed };
  });

  // The assertion is RELATIVE: 2x should finish roughly twice as fast as 1x.
  // A ratio is robust to machine load (both runs absorb the same poll/scheduling
  // latency, which largely cancels), unlike an absolute "~1 s" bound.
  expect(result.ratio).toBeGreaterThan(1.5);
  expect(result.ratio).toBeLessThan(2.6);
  // Sanity: 2x is meaningfully faster than real-time for a 2 s clip.
  expect(result.twoX.elapsed).toBeGreaterThan(0.3);
  expect(result.twoX.elapsed).toBeLessThan(result.oneX.elapsed);
  // Displayed total is media-time (rate-independent) at both speeds.
  expect(result.oneX.total).toBeCloseTo(2.0, 1);
  expect(result.twoX.total).toBeCloseTo(2.0, 1);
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

    // Wait until we're playing inside sentence 0 (not yet across the boundary).
    await (window as any).waitUntil(() => q.currentTime() > 0 && q.currentTime() < 0.9, "inside sentence 0");
    const before = q.currentTime();
    q.nextSentence();
    // currentTime jumps to the start of sentence 1 (~1.0) on load.
    await (window as any).waitUntil(() => q.currentTime() >= 1.0, "advanced to sentence 1");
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

    // Skip to sentence 2 and wait until its buffer is loaded (currentTime at
    // its media base ~2.0). Elapsed into it is still < 0.5 s, so the (single,
    // non-rapid) prev steps back to sentence 1 rather than restarting.
    q.nextSentence();
    q.nextSentence();
    await (window as any).waitUntil(() => q.currentTime() >= 2.0, "loaded sentence 2");
    const before = q.currentTime(); // ≈ 2.0 + small offset, inside sentence 2

    q.prevSentence();
    await (window as any).waitUntil(() => q.currentTime() < 1.5, "stepped back to sentence 1");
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
  // Regression test: after the first prev restarts the current sentence
  // (because >0.5 s of playback elapsed into it), a SECOND prev that lands
  // within PREV_DOUBLECLICK_MS must keep walking back rather than restarting
  // again. The rapid-repeat branch is keyed on the WALL-CLOCK gap between the
  // two prev clicks (Date.now), and short-circuits the elapsed-playback check.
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
    q.nextSentence();              // current = sentence 2 (media base 2.0)
    // Wait until playback is clearly past 0.5 s INTO sentence 2 so the first
    // (non-rapid) prev restarts it instead of stepping back.
    await (window as any).waitUntil(() => q.currentTime() > 2.55, "0.5s into sentence 2");

    // First prev: elapsedInCurrent > 0.5 s -> restart sentence 2 (~2.0).
    q.prevSentence();
    const afterFirst = q.currentTime();

    // Second prev issued BACK-TO-BACK (Date.now gap ~0 ms, unconditionally
    // inside the 1000 ms PREV_DOUBLECLICK_MS window). This is deterministic —
    // no setTimeout to drift under load — and still genuinely exercises the
    // rapid-repeat branch, which ignores elapsed playback and steps back to
    // sentence 1. (The old version slept ~700 ms and flaked when a starved
    // event loop drifted that timer past the 1000 ms window.)
    q.prevSentence();
    await (window as any).waitUntil(() => q.currentTime() < 1.5, "stepped back to sentence 1");
    const afterSecond = q.currentTime();
    return { afterFirst, afterSecond };
  });
  // After first prev: at start of sentence 2 (~2.0).
  expect(result.afterFirst).toBeGreaterThan(1.95);
  expect(result.afterFirst).toBeLessThan(2.3);
  // After second prev (within PREV_DOUBLECLICK_MS): at start of sentence 1 (~1.0).
  expect(result.afterSecond).toBeGreaterThan(0.95);
  expect(result.afterSecond).toBeLessThan(1.4);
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

    await (window as any).waitUntil(() => q.currentTime() > 0, "playback underway");
    const posBefore   = q.currentTime();
    const totalBefore = q.totalScheduledDuration();

    q.setSpeed(2.0);
    // Position and total should NOT jump — playback just gets twice as fast.
    const posAfter   = q.currentTime();
    const totalAfter = q.totalScheduledDuration();
    return { posBefore, posAfter, totalBefore, totalAfter };
  });
  // Playback was genuinely underway (guards against an all-zeros vacuous pass
  // where audio never started and every value is trivially 0/unchanged).
  expect(result.posBefore).toBeGreaterThan(0);
  // Position must not jump.
  expect(Math.abs(result.posAfter - result.posBefore)).toBeLessThan(0.1);
  // Total must not change.
  expect(result.totalBefore).toBeCloseTo(result.totalAfter, 2);
  expect(result.totalBefore).toBeCloseTo(2.0, 1);
  await browser.close();
});
