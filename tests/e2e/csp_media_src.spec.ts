// Regression: the original bug. On a page whose CSP is `media-src 'self'`
// (e.g. anthropic.com), the content-script <audio> blob: load was blocked
// (MediaError 4) and playback froze. With audio moved to the offscreen
// document (extension origin), the read must now play — time-played advances.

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

test("reads play on a media-src 'self' CSP page (offscreen audio)", async () => {
  test.setTimeout(120_000);
  const profile = path.join("/tmp", "readaloud-cspfix-" + Date.now());
  const ctx = await launchExtensionContext(profile);
  const page = await ctx.newPage();
  page.on("console", (m) => { const t = m.text(); if (t.includes("readaloud")) console.log(`[pg] ${t}`); });

  // Serve a page with anthropic-like CSP (media-src lacks blob:).
  await page.route("https://csp.test/**", (route) =>
    route.fulfill({
      status: 200,
      headers: {
        "content-type": "text/html",
        "content-security-policy": "default-src 'self'; media-src 'self'",
      },
      body: "<!doctype html><html><body><p>The market fell sharply today. Investors worried about interest rates. Technology shares led the decline.</p></body></html>",
    }),
  );
  await page.goto("https://csp.test/", { waitUntil: "domcontentloaded" });
  await page.waitForFunction(
    () => document.documentElement.getAttribute("data-readaloud-ready") === "1",
    null, { timeout: 15_000 },
  );
  await page.evaluate(() => {
    const t = (document.querySelector("p") as HTMLElement).innerText;
    document.dispatchEvent(new CustomEvent("readaloud:test-start", { detail: { text: t } }));
  });
  await page.waitForFunction(() => !!document.getElementById("ra-player-host"), null, { timeout: 20_000 });

  // The bug: time-played frozen at 0:00. Assert the elapsed half advances.
  const advanced = await page
    .waitForFunction(() => {
      const root = document.getElementById("ra-player-host")?.shadowRoot;
      const t = root?.getElementById("time")?.textContent || "";
      const m = t.match(/^(\d+):(\d+)/);
      return !!m && parseInt(m[1], 10) * 60 + parseInt(m[2], 10) > 0;
    }, null, { timeout: 90_000 })
    .then(() => true)
    .catch(() => false);

  expect(advanced).toBe(true);
  await ctx.close();
});
