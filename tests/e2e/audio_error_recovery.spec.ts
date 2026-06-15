// Regression: a single undecodable buffer must NOT freeze the whole read.
//
// User-reported bug: the player showed "playing" + "generation done" but the
// time-played never advanced and no audio was heard. The console showed
// "[readaloud] <audio> error" + "[readaloud] play() rejected NotSupportedError".
// Root cause: the AudioQueue advances to the next buffer on the 'ended' event,
// but an undecodable buffer fires the 'error' event instead — and the error
// listener only logged, so playback stalled on that buffer forever.
//
// A WAV with sample-rate 0 / NaN is one confirmed way to produce that
// MediaError SRC_NOT_SUPPORTED (verified), so we also guard the sample rate.

import { test, expect } from "@playwright/test";
import { launchBrowser } from "./launch";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO = path.resolve(__dirname, "../..");
const AUDIO_QUEUE_JS = path.join(REPO, "extension/content/audio_queue.js");

test("an undecodable buffer is skipped, not frozen on", async () => {
  const browser = await launchBrowser();
  const page = await (await browser.newContext()).newPage();
  await page.goto("about:blank");
  await page.addScriptTag({ path: AUDIO_QUEUE_JS });

  const result = await page.evaluate(async () => {
    const waitUntil = async (fn: () => boolean, ms = 6000, step = 20) => {
      const t0 = performance.now();
      while (performance.now() - t0 < ms) { if (fn()) return true; await new Promise((r) => setTimeout(r, step)); }
      return false;
    };
    const q = new (window as any).__ReadAloud.AudioQueue();
    const sr = 24000;
    const good = () => { const f = new Float32Array(sr / 2); for (let i = 0; i < f.length; i++) f[i] = 0.01 * Math.sin(i * 0.01); return f; };

    // Two good sentences (0.5s each).
    q.enqueueSentence(good(), sr, [{ text: "a", start: 0, end: 0.5 }], 0);
    q.enqueueSentence(good(), sr, [{ text: "b", start: 0, end: 0.5 }], 1);
    // Corrupt buffer 0 into an UNDECODABLE blob (not a valid WAV) so its
    // <audio> load fires the 'error' event — exactly the user's failure.
    const garbage = URL.createObjectURL(new Blob([new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7])], { type: "audio/wav" }));
    q._buffers[0].url = garbage;

    await q.start();          // loads buffer 0 → errors → must skip to buffer 1
    q.markEndOfStream();

    // Without recovery, currentTime stays frozen at 0 and never finishes.
    const advanced = await waitUntil(() => q.currentTime() > 0.5); // into buffer 1
    const finished = await waitUntil(() => q.isFinished());
    return { advanced, finished, curIdx: q._currentBufferIdx, t: q.currentTime() };
  });

  await browser.close();
  expect(result.advanced).toBe(true);  // playback moved past the bad buffer
  expect(result.finished).toBe(true);  // and completed the read
  expect(result.curIdx).toBe(1);       // landed on the good buffer
});

test("enqueueSentence guards a bad sample rate (0/NaN) into a decodable buffer", async () => {
  const browser = await launchBrowser();
  const page = await (await browser.newContext()).newPage();
  await page.goto("about:blank");
  await page.addScriptTag({ path: AUDIO_QUEUE_JS });

  const verdicts = await page.evaluate(async () => {
    const q = new (window as any).__ReadAloud.AudioQueue();
    const f = new Float32Array(12000); for (let i = 0; i < f.length; i++) f[i] = 0.01 * Math.sin(i * 0.01);

    // Enqueue with a BAD sample rate. The queue must normalize it so the WAV
    // is decodable rather than producing a NotSupportedError buffer.
    q.enqueueSentence(f, 0 as any, [{ text: "x", start: 0, end: 0.5 }], 0);

    const canPlay = (url: string) => new Promise<string>((res) => {
      const a = new Audio(); a.src = url;
      let done = false; const fin = (k: string) => { if (!done) { done = true; res(k); } };
      a.addEventListener("error", () => fin("error:" + (a.error && a.error.code)));
      a.addEventListener("canplay", () => fin("canplay"));
      setTimeout(() => fin("timeout"), 3000);
    });
    return { storedRate: q._buffers[0].sampleRate, verdict: await canPlay(q._buffers[0].url) };
  });

  await browser.close();
  expect(verdicts.verdict).toBe("canplay");  // the buffer is playable
  expect(verdicts.storedRate).toBeGreaterThan(0);
});
