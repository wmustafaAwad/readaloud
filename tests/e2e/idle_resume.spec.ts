// Regression: "pause for a bit, come back, the extension is unresponsive —
// buttons click but nothing happens; can't resume, download, or change
// sentence." Root cause: Chrome evicts the service worker AND the offscreen
// audio document after ~30s idle, destroying the audio queue (all buffers). A
// fresh, empty offscreen then swallows every command (`if (!queue) return`).
//
// The proxy now retains the read and REHYDRATES the offscreen (rebuild from the
// retained sentences + seek back) when it detects the host clock has gone
// silent. This test simulates the eviction deterministically by closing the
// offscreen document, then verifies a resume click actually resumes playback.

import { test, expect } from "@playwright/test";
import { launchExtensionContext } from "./launch";
import path from "node:path";
import { spawn, ChildProcessByStdio } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { Readable } from "node:stream";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO = path.resolve(__dirname, "../..");
const SERVER_URL = "http://127.0.0.1:8788";

let server: ChildProcessByStdio<null, Readable, Readable> | null = null;
test.beforeAll(async () => {
  try { if ((await fetch(`${SERVER_URL}/voices`)).ok) return; } catch {}
  server = spawn(
    path.join(REPO, ".venv/bin/python"),
    ["-m", "uvicorn", "server.app:app", "--host", "127.0.0.1", "--port", "8788", "--log-level", "warning"],
    { cwd: REPO, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, PYTORCH_ENABLE_MPS_FALLBACK: "1" } },
  );
  for (let i = 0; i < 30; i++) {
    try { if ((await fetch(`${SERVER_URL}/voices`)).ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("server did not start");
});
test.afterAll(() => { if (server) server.kill("SIGTERM"); });

const elapsed = (t: string) => { const m = t.match(/^(\d+):(\d+)/); return m ? +m[1] * 60 + +m[2] : -1; };

test("resume works after the offscreen document is evicted mid-pause", async () => {
  test.setTimeout(120_000);
  const profile = path.join("/tmp", "readaloud-idleresume-" + Date.now());
  const ctx = await launchExtensionContext(profile);
  const page = await ctx.newPage();

  await page.route("https://idle.test/**", (route) =>
    route.fulfill({
      status: 200,
      headers: { "content-type": "text/html" },
      body: "<!doctype html><html><body><p>The quick brown fox jumps over the lazy dog. Investors worried about interest rates today. Technology shares led the market decline this afternoon. Analysts expect continued volatility in the coming weeks ahead.</p></body></html>",
    }),
  );
  await page.goto("https://idle.test/", { waitUntil: "domcontentloaded" });
  await page.waitForFunction(
    () => document.documentElement.getAttribute("data-readaloud-ready") === "1",
    null, { timeout: 15_000 },
  );
  await page.evaluate(() => {
    const t = (document.querySelector("p") as HTMLElement).innerText;
    document.dispatchEvent(new CustomEvent("readaloud:test-start", { detail: { text: t } }));
  });
  await page.waitForFunction(() => !!document.getElementById("ra-player-host"), null, { timeout: 20_000 });

  const readTime = () =>
    page.evaluate(() => {
      const root = document.getElementById("ra-player-host")?.shadowRoot;
      return root?.getElementById("time")?.textContent || "";
    });
  const clickPlay = () =>
    page.evaluate(() => {
      const root = document.getElementById("ra-player-host")?.shadowRoot;
      (root?.getElementById("play") as HTMLElement)?.click();
    });

  // Play until the clock has advanced.
  await page.waitForFunction(() => {
    const root = document.getElementById("ra-player-host")?.shadowRoot;
    const t = root?.getElementById("time")?.textContent || "";
    const m = t.match(/^(\d+):(\d+)/);
    return !!m && parseInt(m[1], 10) * 60 + parseInt(m[2], 10) > 0;
  }, null, { timeout: 90_000 });

  // Pause.
  await clickPlay();
  await page.waitForTimeout(800);
  const pausedTime = await readTime();

  // Simulate the idle eviction deterministically: tear down the offscreen
  // document (this is exactly what Chrome does ~30s into an idle pause).
  const sw = ctx.serviceWorkers()[0] || (await ctx.waitForEvent("serviceworker"));
  await sw.evaluate(async () => { try { await chrome.offscreen.closeDocument(); } catch {} });
  const goneCount = await sw.evaluate(async () =>
    (await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] } as any)).length,
  );
  expect(goneCount).toBe(0); // offscreen (and its audio queue) really is gone

  // Wait past the proxy's clock-staleness window so it treats the offscreen as lost.
  await page.waitForTimeout(3200);

  // Click resume. Before the fix this no-ops on a fresh, empty offscreen.
  await clickPlay();

  const resumed = await page
    .waitForFunction(
      (paused) => {
        const root = document.getElementById("ra-player-host")?.shadowRoot;
        const t = root?.getElementById("time")?.textContent || "";
        const m = t.match(/^(\d+):(\d+)/);
        const e = m ? parseInt(m[1], 10) * 60 + parseInt(m[2], 10) : -1;
        const pm = String(paused).match(/^(\d+):(\d+)/);
        const pe = pm ? parseInt(pm[1], 10) * 60 + parseInt(pm[2], 10) : -1;
        return e > pe;
      },
      pausedTime,
      { timeout: 30_000 },
    )
    .then(() => true)
    .catch(() => false);

  const afterResume = await readTime();
  expect(resumed, `paused at "${pausedTime}", after resume "${afterResume}" — should have advanced`).toBe(true);
  expect(elapsed(afterResume)).toBeGreaterThan(elapsed(pausedTime));

  // The offscreen was rebuilt, not left empty.
  const rebuiltCount = await sw.evaluate(async () =>
    (await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] } as any)).length,
  );
  expect(rebuiltCount).toBe(1);

  await ctx.close();
});
