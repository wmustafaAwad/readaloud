// "Append ReadAloud" engine behaviors:
//   - AudioQueue: reopenForAppend clears endOfStream; a buffer appended after
//     the queue finished auto-resumes playback into it; media position/total
//     continue across the appended block.
//   - Highlighter: appendRange continues globalIdx contiguously so the combined
//     wordList still aligns 1:1 with the audio queue's word indices.

import { test, expect, chromium } from "@playwright/test";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO = path.resolve(__dirname, "../..");
const AUDIO_QUEUE_JS = path.join(REPO, "extension/content/audio_queue.js");
const HIGHLIGHTER_JS = path.join(REPO, "extension/content/highlighter.js");

test("AudioQueue: reopenForAppend clears endOfStream", async () => {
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
    q.enqueueSentence(new Float32Array(2400), 24000, [], 0);
    q.markEndOfStream();
    const before = q.endOfStream;
    q.reopenForAppend();
    const after = q.endOfStream;
    return { before, after };
  });
  expect(r.before).toBe(true);
  expect(r.after).toBe(false);
  await browser.close();
});

test("AudioQueue: a buffer appended after the queue finished auto-resumes playback", async () => {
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
    const tone = (len: number) => {
      const a = new Float32Array(len);
      for (let i = 0; i < len; i++) a[i] = 0.02 * Math.sin(i * 0.05);
      return a;
    };
    // Block A: ~0.2 s. Let it play to completion.
    q.enqueueSentence(tone(Math.floor(sr * 0.2)), sr, [{ text: "a", start: 0, end: 0.2 }], 0);
    q.markEndOfStream();

    // Wait until A has ended.
    await new Promise<void>((resolve) => {
      const t = setInterval(() => {
        if (q.isFinished()) { clearInterval(t); resolve(); }
      }, 50);
    });
    const idxAfterFinish = q._currentBufferIdx;

    // Append block B after A finished (reopen, then enqueue).
    q.reopenForAppend();
    q.enqueueSentence(tone(Math.floor(sr * 0.2)), sr, [{ text: "b", start: 0, end: 0.2 }], 1);

    // Give the auto-resume a moment, then confirm playback advanced into B.
    await new Promise((r2) => setTimeout(r2, 150));
    return {
      idxAfterFinish,
      currentBufferIdx: q._currentBufferIdx,
      bufferCount: q._buffers.length,
      total: q.totalScheduledDuration(),
    };
  });

  // A was buffer 0; after appending, playback advanced to buffer 1.
  expect(r.idxAfterFinish).toBe(0);
  expect(r.bufferCount).toBe(2);
  expect(r.currentBufferIdx).toBe(1);
  expect(r.total).toBeGreaterThan(0.35); // ~0.4 s of media across both blocks
  await browser.close();
});

test("Highlighter.appendRange + reconcile: server idxs continue contiguously across blocks", async () => {
  const browser = await chromium.launch({ headless: false });
  const page = await (await browser.newContext()).newPage();
  await page.setContent(`
<html><body>
<p id="a">alpha beta gamma</p>
<p id="b">delta epsilon</p>
</body></html>`);
  await page.addScriptTag({ path: HIGHLIGHTER_JS });

  const r = await page.evaluate(() => {
    const h = new window.__ReadAloud.Highlighter();
    h.setStyles({ enabled: false }, { enabled: true, color: "#fff176", opacity: 0.8 });

    const ra = document.createRange();
    ra.selectNodeContents(document.getElementById("a")!);
    const firstCount = h.wrapRange(ra);
    // Reconcile the first block (3 server words).
    h.reconcileWithServerWords([
      { text: "alpha", start: 0,   end: 0.2 },
      { text: "beta",  start: 0.2, end: 0.4 },
      { text: "gamma", start: 0.4, end: 0.6 },
    ]);

    const rb = document.createRange();
    rb.selectNodeContents(document.getElementById("b")!);
    const appended = h.appendRange(rb);
    // Reconcile the appended block (2 more server words). The reconciler's
    // cursor + serverWordCounter persist, so these get idxs 3 and 4.
    h.reconcileWithServerWords([
      { text: "delta",   start: 0.6, end: 0.8 },
      { text: "epsilon", start: 0.8, end: 1.0 },
    ]);

    return {
      firstCount,
      appended,
      idxs: h.wordList.map((w: any) => w.idxs.slice()),
      texts: h.wordList.map((w: any) => (w.range ? w.range.toString() : w.el?.textContent ?? "")),
    };
  });

  expect(r.firstCount).toBe(3);
  expect(r.appended).toBe(2);
  // Server idxs must be contiguous 0..4 across both blocks after reconcile.
  expect(r.idxs).toEqual([[0], [1], [2], [3], [4]]);
  expect(r.texts).toEqual(["alpha", "beta", "gamma", "delta", "epsilon"]);
  await browser.close();
});

test("Highlighter: setActive on an appended word highlights the right one", async () => {
  const browser = await chromium.launch({ headless: false });
  const page = await (await browser.newContext()).newPage();
  await page.setContent(`
<html><body>
<p id="a">alpha beta gamma</p>
<p id="b">delta epsilon</p>
</body></html>`);
  await page.addScriptTag({ path: HIGHLIGHTER_JS });

  const activeText = await page.evaluate(() => {
    const h = new window.__ReadAloud.Highlighter();
    h.setStyles({ enabled: false }, { enabled: true, color: "#fff176", opacity: 0.8 });
    const ra = document.createRange();
    ra.selectNodeContents(document.getElementById("a")!);
    h.wrapRange(ra);
    const rb = document.createRange();
    rb.selectNodeContents(document.getElementById("b")!);
    h.appendRange(rb);
    // Stamp idxs via the server-word stream (this is what the live SSE path
    // does — wrap is structural, reconcile assigns idxs).
    h.reconcileWithServerWords([
      { text: "alpha",   start: 0.0, end: 0.2 },
      { text: "beta",    start: 0.2, end: 0.4 },
      { text: "gamma",   start: 0.4, end: 0.6 },
      { text: "delta",   start: 0.6, end: 0.8 },
      { text: "epsilon", start: 0.8, end: 1.0 },
    ]);

    h.setActive(4); // "epsilon", the 2nd appended word
    const hl = CSS.highlights.get("ra-active-word");
    const ranges = Array.from(hl || []);
    return ranges.length === 1 ? ranges[0].toString() : null;
  });

  expect(activeText).toBe("epsilon");
  await browser.close();
});
