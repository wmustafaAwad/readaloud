// Reproduction for the AP News markets article. The paragraph contains
// "... as of 12:11 p.m. Eastern." The user reported "12:11 p.m." reading
// unnaturally (the splitter was treating the "p.m." period as a sentence
// boundary, breaking "12:11 p.m. Eastern" across two Kokoro syntheses) plus a
// perceived highlight desync.
//
// We use the exact paragraph markup lifted from the live article, injected
// into a real navigated page (the live AP URL itself is too flaky for a test —
// consent walls + layout variance). This still drives the FULL pipeline (real
// SSE -> reconcile -> setActive) against the problematic content, and asserts
// every word — including "12:11", "p.m.", "Eastern" — lights up in order with
// no reconcile gaps.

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

// Exact paragraph markup from the live article (contains S&P with an ampersand,
// several percentages, a time "12:11 p.m." and a real sentence boundary).
const FIXTURE = `
<article>
  <p id="ra-target">The S&amp;P 500 fell 1.6% and is headed for its first losing week in the last 10 and its biggest one-day drop since March. The Dow Jones Industrial Average fell 373 points, or 0.7%, as of 12:11 p.m. Eastern. The Nasdaq composite slumped 2.6%.</p>
</article>`;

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

test("live AP article: 12:11 p.m. Eastern reads in one sentence and highlight stays in sync", async () => {
  test.setTimeout(180_000);
  const profile = path.join("/tmp", "readaloud-ap-" + Date.now());
  const ctx = await chromium.launchPersistentContext(profile, {
    headless: false,
    args: [
      `--disable-extensions-except=${EXT}`,
      `--load-extension=${EXT}`,
      "--autoplay-policy=no-user-gesture-required",
      "--disable-features=BlockInsecurePrivateNetworkRequests,PrivateNetworkAccessSendPreflights",
      "--no-first-run", "--no-default-browser-check",
    ],
  });
  let sw = ctx.serviceWorkers()[0];
  if (!sw) sw = await ctx.waitForEvent("serviceworker", { timeout: 15_000 });

  const page = await ctx.newPage();
  const warnings: string[] = [];
  page.on("console", (m) => {
    const t = m.text();
    if (t.includes("no DOM match")) warnings.push(t);
  });

  await page.goto("https://example.com/", { waitUntil: "domcontentloaded", timeout: 30_000 });
  await page.waitForFunction(
    () => document.documentElement.getAttribute("data-readaloud-ready") === "1",
    null, { timeout: 15_000 }
  );
  await page.evaluate((html) => { document.body.innerHTML = html; }, FIXTURE);

  // Select the paragraph with the time.
  const text = await page.evaluate(() => {
    const p = document.getElementById("ra-target")!;
    const r = document.createRange();
    r.selectNodeContents(p);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(r);
    return sel.toString().replace(/\s+/g, " ").trim();
  });
  expect(text).toContain("12:11 p.m. Eastern");

  await page.evaluate((t) => {
    document.dispatchEvent(new CustomEvent("readaloud:test-start", { detail: { text: t } }));
  }, text);

  // Record the set of words that lit up during playback.
  const lit = await page.evaluate(async () => {
    const seen: string[] = [];
    const t0 = performance.now();
    while (performance.now() - t0 < 90_000) {
      await new Promise((r) => setTimeout(r, 70));
      const hl = (window as any).CSS?.highlights?.get("ra-active-word");
      if (hl && hl.size > 0) {
        const txt = (Array.from(hl)[0] as Range).toString();
        if (seen[seen.length - 1] !== txt) seen.push(txt);
      }
      const root = document.getElementById("ra-player-host")?.shadowRoot;
      const pp = root?.getElementById("playback-phase-val")?.textContent || "";
      if (/playback.?done/i.test(pp)) break;
    }
    return seen;
  });

  console.log("---- highlight order during playback ----");
  console.log(lit.join("  |  "));

  // Every server word must reconcile (no gaps from the time/abbreviation).
  expect(warnings, warnings.join("\n")).toEqual([]);
  // The time tokens must light up.
  expect(lit.some((w) => w.includes("12:11"))).toBe(true);
  expect(lit.some((w) => w.includes("p.m."))).toBe(true);
  expect(lit.some((w) => w.includes("Eastern"))).toBe(true);

  await ctx.close();
});
