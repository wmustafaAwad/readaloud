// Regression: "elapsed stuck at 0:00 while playing, but correct when paused."
// The clock interpolator must not mix time origins: the host clock's timestamp
// is the OFFSCREEN document's performance.now(), while the interpolator
// extrapolates with the CONTENT page's performance.now(). If the offscreen was
// created BEFORE the current page loaded, that delta is large-negative ->
// interpolated position floors to 0:00 while playing (pause bypasses
// interpolation, so it showed the truth). We force offscreen-before-page (a 4s
// origin skew) and assert the elapsed actually advances during playback.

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

test("elapsed advances while playing even when the offscreen predates the page", async () => {
  test.setTimeout(120_000);
  const profile = path.join("/tmp", "readaloud-clkorigin-" + Date.now());
  const ctx = await launchExtensionContext(profile);

  // Create the offscreen NOW, before the content page exists, so its
  // performance.now() time origin is well ahead of the page's.
  const sw = ctx.serviceWorkers()[0] || (await ctx.waitForEvent("serviceworker"));
  await sw.evaluate(async () => { await (globalThis as any).__raEnsureOffscreen(); });
  await new Promise((r) => setTimeout(r, 4000)); // 4s origin skew

  const page = await ctx.newPage();
  await page.route("https://clk.test/**", (route) =>
    route.fulfill({
      status: 200,
      headers: { "content-type": "text/html" },
      body: "<!doctype html><html><body><p>The quick brown fox jumps over the lazy dog. Investors worried about interest rates today. Technology shares led the market decline this afternoon.</p></body></html>",
    }),
  );
  await page.goto("https://clk.test/", { waitUntil: "domcontentloaded" });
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

  // Sample the elapsed while it should be playing.
  const samples: string[] = [];
  for (let i = 0; i < 12; i++) { await page.waitForTimeout(500); samples.push(await readTime()); }

  // Pause and read.
  await page.evaluate(() => {
    const root = document.getElementById("ra-player-host")?.shadowRoot;
    (root?.getElementById("play") as HTMLElement)?.click();
  });
  await page.waitForTimeout(800);
  const paused = await readTime();

  const elapsed = (t: string) => { const m = t.match(/^(\d+):(\d+)/); return m ? +m[1] * 60 + +m[2] : -1; };
  const maxWhilePlaying = Math.max(...samples.map(elapsed));

  // The bug froze this at 0 for the whole playback; it must advance.
  expect(maxWhilePlaying).toBeGreaterThan(0);
  // And the paused readout should be consistent (>0), not ahead of nothing.
  expect(elapsed(paused)).toBeGreaterThan(0);

  await ctx.close();
});
