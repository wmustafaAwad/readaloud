// Two-part regression test for end-of-stream semantics:
//   1. AudioQueue (unit): once markEndOfStream() has been called AND the last
//      scheduled audio has finished playing, isBuffering() must return false
//      and isFinished() must return true.
//   2. Full extension (integration): after the server emits SSE 'done' and
//      all enqueued audio has played out, the player must NOT display
//      'Buffering' and the displayed total time must equal the actual scheduled
//      audio duration (no estimated_minutes_left component).

import { test, expect, chromium } from "@playwright/test";
import path from "node:path";
import { spawn, ChildProcessByStdio } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { Readable } from "node:stream";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO = path.resolve(__dirname, "../..");
const EXT = path.resolve(REPO, "extension");
const SERVER_URL = "http://127.0.0.1:8788";
const AUDIO_QUEUE_JS = path.join(REPO, "extension/content/audio_queue.js");

let server: ChildProcessByStdio<null, Readable, Readable> | null = null;

test.beforeAll(async () => {
  try {
    const r = await fetch(`${SERVER_URL}/voices`);
    if (r.ok) return;
  } catch {}
  server = spawn(
    path.join(REPO, ".venv/bin/python"),
    ["-m", "uvicorn", "server.app:app", "--host", "127.0.0.1", "--port", "8788", "--log-level", "warning"],
    { cwd: REPO, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, PYTORCH_ENABLE_MPS_FALLBACK: "1" } },
  );
  for (let i = 0; i < 30; i++) {
    try {
      const r = await fetch(`${SERVER_URL}/voices`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("server did not start");
});

test.afterAll(() => { if (server) server.kill("SIGTERM"); });

// ---------------------------------------------------------------------------
// Unit test: AudioQueue's end-of-stream semantics
// ---------------------------------------------------------------------------
test("AudioQueue: markEndOfStream stops isBuffering once audio is done", async () => {
  const browser = await chromium.launch({
    headless: false,
    args: ["--autoplay-policy=no-user-gesture-required"],
  });
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto("about:blank");
  await page.addScriptTag({ path: AUDIO_QUEUE_JS });

  const result = await page.evaluate(async () => {
    // Wait for real state transitions rather than sleeping fixed durations:
    // <audio> playback lags the wall clock under load, so a fixed sleep can
    // sample "past audio end" while the buffer is still playing — the exact
    // cause of this test's historical flakiness. Throws on timeout (never
    // returns false) so a transition that never happens fails loudly at the
    // real site instead of as a confusing downstream assertion ~8 s later.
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
    const halfSec = new Float32Array(sr / 2); // 0.5 s
    for (let i = 0; i < halfSec.length; i++) halfSec[i] = 0.01 * Math.sin(i * 0.01);
    q.enqueueSentence(halfSec, sr, [{ text: "x", start: 0, end: 0.5 }], 0);

    // Mid-playback (as soon as it actually starts): buffering=false, finished=false.
    await waitUntil(() => q.currentTime() > 0, "playback started");
    const mid_buffering = q.isBuffering();
    const mid_finished  = q.isFinished?.() ?? false;

    // Wait until the buffer finishes; stream still open -> buffering=true,
    // finished=false.
    await waitUntil(() => q.isBuffering(), "entered buffering");
    const before_mark_buffering = q.isBuffering();
    const before_mark_finished  = q.isFinished?.() ?? false;

    // After end-of-stream is marked, the same finished buffer means
    // finished=true and buffering=false — wait for that transition.
    q.markEndOfStream?.();
    await waitUntil(() => (q.isFinished?.() ?? false) && !q.isBuffering(), "finished after end-of-stream");
    const after_mark_buffering = q.isBuffering();
    const after_mark_finished  = q.isFinished?.() ?? false;

    q.stop();
    return {
      mid_buffering, mid_finished,
      before_mark_buffering, before_mark_finished,
      after_mark_buffering, after_mark_finished,
    };
  });

  expect(result.mid_buffering).toBe(false);
  expect(result.mid_finished).toBe(false);
  expect(result.before_mark_buffering).toBe(true);
  expect(result.before_mark_finished).toBe(false);
  expect(result.after_mark_buffering).toBe(false);
  expect(result.after_mark_finished).toBe(true);

  await browser.close();
});

// ---------------------------------------------------------------------------
// Integration test: after SSE 'done', the player must reflect end-of-stream
// ---------------------------------------------------------------------------
test("Extension: after SSE 'done', no 'Buffering' and total time is exact", async () => {
  const profile = path.join("/tmp", "readaloud-eos-profile-" + Date.now());
  const ctx = await chromium.launchPersistentContext(profile, {
    headless: false,
    args: [
      `--disable-extensions-except=${EXT}`,
      `--load-extension=${EXT}`,
      "--autoplay-policy=no-user-gesture-required",
      "--disable-features=BlockInsecurePrivateNetworkRequests,PrivateNetworkAccessSendPreflights",
      "--no-first-run",
      "--no-default-browser-check",
    ],
  });

  let sw = ctx.serviceWorkers()[0];
  if (!sw) sw = await ctx.waitForEvent("serviceworker", { timeout: 15_000 });
  expect(sw).toBeTruthy();

  const page = await ctx.newPage();
  page.on("console", (msg) => {
    if (msg.text().includes("readaloud") || msg.type() === "error") {
      console.log(`[page-${msg.type()}] ${msg.text()}`);
    }
  });
  await page.goto("https://en.wikipedia.org/wiki/Computer", { waitUntil: "domcontentloaded", timeout: 30_000 });
  await page.waitForSelector("#mw-content-text p:not(.mw-empty-elt)", { state: "attached", timeout: 15_000 });

  // Capture a short text so we don't wait forever for audio to finish.
  const text: string = await page.evaluate(() => {
    const ps = Array.from(document.querySelectorAll("#mw-content-text p:not(.mw-empty-elt)"))
      .filter((p) => (p as HTMLElement).innerText.trim().length > 50);
    const target = ps[0] as HTMLElement;
    return target.innerText.split(/\s+/).slice(0, 10).join(" ");
  });
  expect(text.length).toBeGreaterThan(20);

  await page.waitForFunction(
    () => document.documentElement.getAttribute("data-readaloud-ready") === "1",
    null, { timeout: 15_000 }
  );

  await page.evaluate((t) => {
    document.dispatchEvent(new CustomEvent("readaloud:test-start", { detail: { text: t } }));
  }, text);

  // Player must appear.
  await page.waitForFunction(() => !!document.getElementById("ra-player-host"), null, { timeout: 20_000 });

  // Wait for end-of-playback — surfaced as playbackPhase = "playback done"
  // (set only after queue.isFinished(): SSE 'done' + all audio actually played).
  await page.waitForFunction(
    () => {
      const host = document.getElementById("ra-player-host");
      const pb = host?.shadowRoot?.getElementById("playback-phase-val")?.textContent || "";
      return pb.trim() === "playback done";
    },
    null, { timeout: 120_000 }
  );

  // Now assert: playback-phase is not 'buffering', server-phase reached
  // 'generation done', and the displayed elapsed/total halves agree.
  const finalState = await page.evaluate(() => {
    const host = document.getElementById("ra-player-host");
    const root = host?.shadowRoot;
    const serverPhase   = root?.getElementById("server-phase-val")?.textContent?.trim() || "";
    const playbackPhase = root?.getElementById("playback-phase-val")?.textContent?.trim() || "";
    const timeTxt = root?.getElementById("time")?.textContent || "";
    return { serverPhase, playbackPhase, timeTxt };
  });

  expect(finalState.serverPhase).toBe("generation done");
  expect(finalState.playbackPhase).toBe("playback done");
  // timeTxt format is "M:SS / M:SS" or "H:MM:SS / H:MM:SS". Parse both halves.
  const m = finalState.timeTxt.match(/^(\S+)\s*\/\s*(\S+)$/);
  expect(m).not.toBeNull();
  const left  = parseTime(m![1]);
  const right = parseTime(m![2]);
  // After end-of-stream, the elapsed half should equal the locked total (give
  // or take 100 ms of rendering jitter). Any larger gap means there's still an
  // estimate component being added to the right side.
  expect(Math.abs(left - right)).toBeLessThan(0.5);

  await ctx.close();
});

function parseTime(s: string): number {
  const parts = s.split(":").map((x) => parseInt(x, 10));
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return parts[0] || 0;
}
