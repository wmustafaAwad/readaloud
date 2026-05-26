// AudioQueue speed control + sentence navigation.
//
// What we're guarding:
//   - setSpeed BEFORE enqueue actually shortens/lengthens the scheduled
//     duration of new buffers.
//   - setSpeed AFTER enqueue, mid-playback, retimes the audio that's already
//     in flight — the user-visible totalScheduledDuration must drop (for >1x)
//     or rise (for <1x), and the words still to be heard must shift their
//     absStart/absEnd in step with the rate.
//   - nextSentence() jumps the audio clock to the start of the following
//     buffer.
//   - prevSentence() jumps back to the start of the current sentence if we're
//     more than 0.5 s in, else to the previous one.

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

test("setSpeed BEFORE enqueue: total duration scales with 1/rate", async () => {
  const { browser, page } = await newQueuePage();
  const result = await page.evaluate(async () => {
    const Q = window.__ReadAloud.AudioQueue;
    const q = new Q();
    await q.start();
    q.setSpeed(2.0); // before any audio
    const sr = 24000;
    const oneSecond = new Float32Array(sr);
    q.enqueueSentence(oneSecond, sr, [{ text: "x", start: 0, end: 1 }], 0);
    return { totalScheduled: q.totalScheduledDuration(), rate: q.playbackRate };
  });
  expect(result.rate).toBe(2.0);
  // 1.0 s of buffer at rate=2 should schedule to ~0.5 s of real time.
  expect(result.totalScheduled).toBeGreaterThan(0.45);
  expect(result.totalScheduled).toBeLessThan(0.55);
  await browser.close();
});

test("setSpeed AFTER enqueue, mid-playback: retimes the remaining audio", async () => {
  const { browser, page } = await newQueuePage();
  const result = await page.evaluate(async () => {
    const Q = window.__ReadAloud.AudioQueue;
    const q = new Q();
    await q.start();
    const sr = 24000;
    const fourSeconds = new Float32Array(sr * 4);
    q.enqueueSentence(
      fourSeconds, sr,
      [
        { text: "a", start: 0, end: 1 },
        { text: "b", start: 1, end: 2 },
        { text: "c", start: 2, end: 3 },
        { text: "d", start: 3, end: 4 },
      ],
      0,
    );
    const totalBefore = q.totalScheduledDuration();
    // Wait 1 real second so 1 s of audio has played out (at rate=1).
    await new Promise((r) => setTimeout(r, 1000));
    q.setSpeed(2.0);
    const totalAfter = q.totalScheduledDuration();
    // Snapshot the absEnd of word "d" — it should now sit much closer in time
    // to "now" than it did before the speed change.
    const wd = q.alignment.find((w) => w.text === "d");
    const ctxNow = q.ctx.currentTime;
    return {
      totalBefore,
      totalAfter,
      wdAbsEnd: wd?.absEnd,
      ctxNow,
    };
  });
  // Before: ~4 s scheduled.
  expect(result.totalBefore).toBeGreaterThan(3.9);
  expect(result.totalBefore).toBeLessThan(4.1);
  // After: 1 s already played at rate=1 + remaining 3 s of buffer at rate=2
  // = 1 + 1.5 = 2.5 s total.
  expect(result.totalAfter).toBeGreaterThan(2.3);
  expect(result.totalAfter).toBeLessThan(2.7);
  // Word "d" used to end ~4.0 s after queue.start(); after the rate change at
  // ctxNow ~ 1.0, it should end at ctxNow + (4-1)/2 = ~ ctxNow + 1.5 = ~2.5.
  expect(result.wdAbsEnd! - result.ctxNow).toBeGreaterThan(1.3);
  expect(result.wdAbsEnd! - result.ctxNow).toBeLessThan(1.7);
  await browser.close();
});

test("nextSentence() jumps current playback to the next buffer's start", async () => {
  const { browser, page } = await newQueuePage();
  const result = await page.evaluate(async () => {
    const Q = window.__ReadAloud.AudioQueue;
    const q = new Q();
    await q.start();
    const sr = 24000;
    const onesec = () => new Float32Array(sr);
    // Three 1-second sentences back to back.
    q.enqueueSentence(onesec(), sr, [{ text: "a", start: 0, end: 1 }], 0);
    q.enqueueSentence(onesec(), sr, [{ text: "b", start: 0, end: 1 }], 1);
    q.enqueueSentence(onesec(), sr, [{ text: "c", start: 0, end: 1 }], 2);

    // 0.2 s into sentence 0.
    await new Promise((r) => setTimeout(r, 200));
    const elapsedBefore = q.currentTime();

    q.nextSentence();
    // The new scheduling starts at ctx.currentTime; total scheduled audio drops
    // by the part of sentence 0 we skipped (~0.8 s).
    await new Promise((r) => setTimeout(r, 50));
    const elapsedAfter = q.currentTime();
    const total = q.totalScheduledDuration();

    return { elapsedBefore, elapsedAfter, total };
  });
  // Was ~0.2 s into sentence 0 (~0.2 s elapsed); after the jump, audio time
  // resets to the start of sentence 1 (currentTime starts from 0 inside the
  // new schedule, then ticks a small amount).
  expect(result.elapsedBefore).toBeGreaterThan(0.15);
  expect(result.elapsedBefore).toBeLessThan(0.30);
  expect(result.elapsedAfter).toBeLessThan(0.15); // tiny elapsed in new schedule
  // Total = the 0.2 s already played in seg0 + seg1 (1 s) + seg2 (1 s) = 2.2 s.
  // (The skipped 0.8 s tail of seg0 is correctly removed from the total —
  // before the jump, total was 3.0 s; after, 2.2 s.)
  expect(result.total).toBeGreaterThan(2.1);
  expect(result.total).toBeLessThan(2.35);
  await browser.close();
});

test("prevSentence() near sentence start jumps to the previous sentence", async () => {
  const { browser, page } = await newQueuePage();
  const result = await page.evaluate(async () => {
    const Q = window.__ReadAloud.AudioQueue;
    const q = new Q();
    await q.start();
    const sr = 24000;
    const onesec = () => new Float32Array(sr);
    q.enqueueSentence(onesec(), sr, [{ text: "a", start: 0, end: 1 }], 0);
    q.enqueueSentence(onesec(), sr, [{ text: "b", start: 0, end: 1 }], 1);

    // Wait 1.2 s — we're 0.2 s into sentence 1.
    await new Promise((r) => setTimeout(r, 1200));

    q.prevSentence();
    // Because elapsedInSeg (0.2 s) <= 0.5 s, we jumped to sentence 0.
    await new Promise((r) => setTimeout(r, 50));
    // Look at the next segment that hasn't finished yet — that's where
    // playback resumes after the jump.
    const ctxNow = q.ctx.currentTime;
    const live = q._segments.filter((s) => s.startAt + s.duration > ctxNow);
    return {
      liveCount: live.length,
      firstLiveBufferIdx: live[0]?.bufferIdx,
      lastLiveBufferIdx: live[live.length - 1]?.bufferIdx,
    };
  });
  // After the jump, the live (future) segments are: rescheduled sentence 0,
  // then sentence 1.
  expect(result.liveCount).toBe(2);
  expect(result.firstLiveBufferIdx).toBe(0);
  expect(result.lastLiveBufferIdx).toBe(1);
  await browser.close();
});
