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

async function waitForServer(maxMs = 30_000) {
  const start = Date.now();
  while (Date.now() - start < maxMs) {
    try {
      const r = await fetch(`${SERVER_URL}/voices`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("server did not start within " + maxMs + "ms");
}

test.beforeAll(async () => {
  // Probe in case the server is already running.
  try {
    const r = await fetch(`${SERVER_URL}/voices`);
    if (r.ok) return;
  } catch {}

  server = spawn(
    path.join(REPO, ".venv/bin/python"),
    [
      "-m",
      "uvicorn",
      "server.app:app",
      "--host",
      "127.0.0.1",
      "--port",
      "8788",
      "--log-level",
      "warning",
    ],
    {
      cwd: REPO,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, PYTORCH_ENABLE_MPS_FALLBACK: "1" },
    }
  );
  server.stderr.on("data", (chunk) => process.stderr.write(`[server] ${chunk}`));
  server.stdout.on("data", (chunk) => process.stdout.write(`[server] ${chunk}`));
  await waitForServer();
});

test.afterAll(() => {
  if (server) server.kill("SIGTERM");
});

test("ReadAloud on Wikipedia: player appears and word highlights", async () => {
  const profile = path.join(REPO, "/tmp/readaloud-pw-profile-" + Date.now());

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

  // Wait for the service worker to register.
  let sw = ctx.serviceWorkers()[0];
  if (!sw) sw = await ctx.waitForEvent("serviceworker", { timeout: 15_000 });
  expect(sw).toBeTruthy();

  const page = await ctx.newPage();
  page.on("console", (msg) => {
    const t = msg.text();
    if (t.includes("readaloud") || msg.type() === "error") {
      console.log(`[page-${msg.type()}] ${t}`);
    }
  });
  page.on("pageerror", (err) => console.log(`[page-error] ${err.message}`));

  await page.goto("https://en.wikipedia.org/wiki/Computer", {
    waitUntil: "domcontentloaded",
    timeout: 30_000,
  });
  await page.waitForSelector("#mw-content-text p:not(.mw-empty-elt)", {
    state: "attached",
    timeout: 15_000,
  });

  // Select the first non-empty paragraph and capture its text (first 25 words to keep the test fast).
  const text: string = await page.evaluate(() => {
    const ps = Array.from(
      document.querySelectorAll("#mw-content-text p:not(.mw-empty-elt)")
    ).filter((p) => (p as HTMLElement).innerText.trim().length > 50);
    const target = ps[0] as HTMLElement;
    if (!target) return "";
    const words = target.innerText.split(/\s+/).slice(0, 25).join(" ");
    // Build a selection over just those first 25 words
    const range = document.createRange();
    const tn = target.firstChild;
    if (tn && tn.nodeType === Node.TEXT_NODE) {
      const data = (tn as Text).data;
      const cutoff = Math.min(data.length, words.length);
      range.setStart(tn, 0);
      range.setEnd(tn, cutoff);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
    }
    return words;
  });
  expect(text.length).toBeGreaterThan(20);

  // Wait for the content script to be installed (it flags readiness on <html>).
  await page.waitForFunction(
    () => document.documentElement.getAttribute("data-readaloud-ready") === "1",
    null,
    { timeout: 15_000 }
  );

  // Trigger read-aloud via a CustomEvent on `document` (shared DOM across worlds).
  await page.evaluate((t) => {
    document.dispatchEvent(
      new CustomEvent("readaloud:test-start", { detail: { text: t } })
    );
  }, text);

  // Player host must appear in the DOM.
  await page.waitForFunction(
    () => !!document.getElementById("ra-player-host"),
    null,
    { timeout: 20_000 }
  );

  // The active-word CSS Highlight should be populated once the model warms up
  // and the first audio plays. (We highlight via the CSS Custom Highlight API
  // now — no .ra-word spans — so the page DOM is never mutated.)
  await page.waitForFunction(
    () => {
      const hl = (window as any).CSS?.highlights?.get("ra-active-word");
      return hl && hl.size > 0;
    },
    null,
    { timeout: 90_000 }
  );

  // Word counter should have advanced.
  await page.waitForFunction(
    () => {
      const host = document.getElementById("ra-player-host");
      const root = host?.shadowRoot;
      const txt = root?.getElementById("words")?.textContent || "";
      const match = txt.match(/(\d+)/);
      return match && parseInt(match[1], 10) >= 1;
    },
    null,
    { timeout: 30_000 }
  );

  await ctx.close();
});
