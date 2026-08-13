import { test, expect } from "@playwright/test";
import { launchBrowser } from "./launch";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO = path.resolve(__dirname, "../..");

async function withProxy() {
  const browser = await launchBrowser();
  const page = await (await browser.newContext()).newPage();
  await page.goto("about:blank");
  await page.addScriptTag({ path: path.join(REPO, "extension/content/clock_interpolator.js") });
  await page.addScriptTag({ path: path.join(REPO, "extension/content/audio_queue_proxy.js") });
  return { browser, page };
}

test("AudioQueueProxy emits the right commands and tracks host clock events", async () => {
  const { browser, page } = await withProxy();
  const r = await page.evaluate(() => {
    const NS = (window as any).__ReadAloud;
    const sent: any[] = [];
    let handler: any = null;
    const transport = { send: (m: any) => sent.push(m), onMessage: (h: any) => { handler = h; } };
    const q = new NS.AudioQueueProxy(transport, "sess-1");
    let advanceIdx = -1;
    q.onWordAdvance = (idx: number) => { advanceIdx = idx; };

    q.enqueueSentence("AAAAAA==", 24000, [{ text: "x", start: 0, end: 0.1 }], 0); // base64 audio
    q.setSpeed(2.0);
    q.pause();
    q.markEndOfStream();

    // Host reports a clock tick while playing with active word idx 0.
    handler({ type: "ra-audio:clock", sessionId: "sess-1", mediaPos: 0.05, rate: 2, phase: "playing", total: 0.1, activeIdx: 0, stamp: (performance as any).now() });
    q._pump(); // force a tick (rAF-driven in prod)

    return {
      cmds: sent.map((m) => m.type),
      enqHasAudio: typeof sent[0]?.audioB64 === "string" && sent[0].audioB64.length > 0,
      speed: sent.find((m) => m.type === "ra-audio:setSpeed")?.rate,
      advanceIdx,
      total: q.totalScheduledDuration(),
      phase: q.playbackPhase(),
      eos: q.endOfStream,
    };
  });
  await browser.close();
  expect(r.cmds).toEqual(["ra-audio:enqueue", "ra-audio:setSpeed", "ra-audio:pause", "ra-audio:end-of-stream"]);
  expect(r.enqHasAudio).toBe(true);
  expect(r.speed).toBe(2.0);
  expect(r.advanceIdx).toBe(0);
  expect(r.total).toBeCloseTo(0.1, 2);
  expect(r.phase).toBe("playing");
  expect(r.eos).toBe(true);
});

test("AudioQueueProxy ignores the host's foreign-origin clock timestamp", async () => {
  // Regression: the host clock's `stamp` is the offscreen document's
  // performance.now() — a DIFFERENT time origin than the page. Feeding it to
  // the interpolator (which extrapolates with the page's performance.now())
  // produced a large-negative elapsed and froze the displayed time at 0:00
  // while playing. The proxy must let the interpolator stamp locally.
  const { browser, page } = await withProxy();
  const r = await page.evaluate(() => {
    const NS = (window as any).__ReadAloud;
    let handler: any = null;
    const transport = { send: () => {}, onMessage: (h: any) => { handler = h; } };
    const q = new NS.AudioQueueProxy(transport, "sess-1");
    // A "playing" clock whose stamp is far in the future relative to our
    // performance.now() (simulating an offscreen doc created before this page).
    handler({ type: "ra-audio:clock", sessionId: "sess-1", mediaPos: 3, rate: 1, phase: "playing", total: 10, activeIdx: 0, stamp: (performance as any).now() + 60000 });
    return { pos: q.currentTime() };
  });
  await browser.close();
  // Before the fix: 3 + min((now-(now+60000))/1000, 0.75) = 3 - 60 = -57 -> "0:00".
  // After: interpolator stamps locally, so position stays at ~mediaPos.
  expect(r.pos).toBeGreaterThanOrEqual(3);
  expect(r.pos).toBeLessThan(4);
});

test("AudioQueueProxy drops stale-session host messages", async () => {
  const { browser, page } = await withProxy();
  const r = await page.evaluate(() => {
    const NS = (window as any).__ReadAloud;
    let handler: any = null;
    const transport = { send: () => {}, onMessage: (h: any) => { handler = h; } };
    const q = new NS.AudioQueueProxy(transport, "sess-A");
    // A clock from a DIFFERENT session must be ignored.
    handler({ type: "ra-audio:clock", sessionId: "sess-OTHER", mediaPos: 9, rate: 1, phase: "playing", total: 9, activeIdx: 5, stamp: (performance as any).now() });
    return { total: q.totalScheduledDuration(), phase: q.playbackPhase() };
  });
  await browser.close();
  expect(r.total).toBe(0);     // unchanged — stale message ignored
  expect(r.phase).toBe("idle");
});

test("AudioQueueProxy surfaces a host error via onError", async () => {
  const { browser, page } = await withProxy();
  const r = await page.evaluate(() => {
    const NS = (window as any).__ReadAloud;
    let handler: any = null;
    const transport = { send: () => {}, onMessage: (h: any) => { handler = h; } };
    const q = new NS.AudioQueueProxy(transport, "sess-1");
    let got: string | null = null;
    q.onError = (msg: string) => { got = msg; };
    handler({ type: "ra-audio:error", sessionId: "sess-1", message: "Audio could not be played on this page." });
    // A stale-session error must be ignored.
    handler({ type: "ra-audio:error", sessionId: "OTHER", message: "ignored" });
    return { got };
  });
  await browser.close();
  expect(r.got).toBe("Audio could not be played on this page.");
});
