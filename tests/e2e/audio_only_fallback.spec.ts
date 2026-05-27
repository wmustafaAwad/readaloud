// When the selected text can't be located in the DOM (a PDF — Chrome's
// built-in viewer renders text via an out-of-process plugin with no DOM text
// layer — or a selection that was cleared), ReadAloud must still READ the
// text (audio only), not abort with "Lost track of the selection". This test
// simulates the no-DOM-range case by triggering a read with text that does
// not appear on the page.

import { test, expect, chromium } from "@playwright/test";
import path from "node:path";
import { spawn, ChildProcessByStdio } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { Readable } from "node:stream";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const EXT = path.resolve(__dirname, "../../extension");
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

test("text absent from the DOM reads audio-only without erroring", async () => {
  const profile = path.join("/tmp", "readaloud-audioonly-" + Date.now());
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

  const page = await ctx.newPage();
  // Use a real navigation so the manifest content script injects (setContent
  // pages don't trigger content_scripts).
  await page.goto("https://example.com/", { waitUntil: "domcontentloaded", timeout: 30_000 });
  await page.waitForFunction(
    () => document.documentElement.getAttribute("data-readaloud-ready") === "1",
    null, { timeout: 15_000 }
  );

  // Trigger a read with text that does NOT exist anywhere on the page,
  // mimicking a PDF selection whose text isn't in our DOM.
  await page.evaluate(() => {
    document.dispatchEvent(new CustomEvent("readaloud:test-start", {
      detail: { text: "Numbering only a few in the thirties." },
    }));
  }, );

  // Player mounts.
  await page.waitForFunction(() => !!document.getElementById("ra-player-host"), null, { timeout: 20_000 });

  // It must reach "generating"/"generation done" (audio is being produced) —
  // i.e. it did NOT abort — and the error region must stay hidden.
  await page.waitForFunction(
    () => {
      const root = document.getElementById("ra-player-host")?.shadowRoot;
      const sp = root?.getElementById("server-phase-val")?.textContent || "";
      return /generating|generation done/.test(sp);
    },
    null, { timeout: 90_000 }
  );

  const errHidden = await page.evaluate(() => {
    const root = document.getElementById("ra-player-host")?.shadowRoot;
    const e = root?.getElementById("error-msg") as HTMLElement | null;
    return !e || e.hidden;
  });
  expect(errHidden).toBe(true);

  await ctx.close();
});
