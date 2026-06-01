// Live reproduction for the dreamplace2 page: paragraph contains six "→"
// hyperlinks, a "2.0.0" version inside <code>, a "d0d2b03" commit hash inside
// <code>, and an em-dash "—". User reports "2.0.0" and "→" never light up
// during their audio span. This test runs the FULL pipeline (real SSE, real
// reconcile, real setActive) against an injected fixture mirroring the page
// (including its <code> styling) and polls CSS.highlights as audio plays.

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

const FIXTURE = `
<style>
  :root { --code-bg: #1a1f27; --accent-2: #ffb86b; }
  p code { background: var(--code-bg); padding: 1px 5px; border-radius: 4px;
           font-family: monospace; font-size: 13.5px; color: var(--accent-2); }
</style>
<article>
  <p id="ra-target">Every code excerpt is pinned to git tag <code>2.0.0</code> (commit <code>d0d2b03</code>, 2019-12-15) of <a href="#">limbo018/DREAMPlace</a> — the exact release that ships with the paper.</p>
</article>`;

test("live: every read word lights up — including 2.0.0 and symbols", async () => {
  test.setTimeout(180_000);
  const profile = path.join("/tmp", "readaloud-dreamplace-" + Date.now());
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
  page.on("console", (m) => {
    const t = m.text();
    if (t.includes("readaloud")) console.log(`[page-${m.type()}] ${t}`);
  });

  await page.goto("https://example.com/", { waitUntil: "domcontentloaded", timeout: 30_000 });
  await page.waitForFunction(
    () => document.documentElement.getAttribute("data-readaloud-ready") === "1",
    null, { timeout: 15_000 }
  );
  await page.evaluate((html) => { document.body.innerHTML = html; }, FIXTURE);

  // Select the paragraph.
  const text = await page.evaluate(() => {
    const p = document.getElementById("ra-target")!;
    const r = document.createRange();
    r.selectNodeContents(p);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(r);
    return sel.toString().replace(/\s+/g, " ").trim();
  });

  await page.evaluate((t) => {
    document.dispatchEvent(new CustomEvent("readaloud:test-start", { detail: { text: t } }));
  }, text);

  // Poll the active highlight every 100ms. Record the set of texts that lit
  // up at any point during the read. We care that "2.0.0" appeared.
  const lit = await page.evaluate(async () => {
    const seen = new Set<string>();
    const t0 = performance.now();
    while (performance.now() - t0 < 60_000) {
      await new Promise((r) => setTimeout(r, 80));
      const hl = (window as any).CSS?.highlights?.get("ra-active-word");
      if (hl && hl.size > 0) {
        for (const r of Array.from(hl) as Range[]) seen.add(r.toString());
      }
      // Stop once playback finishes.
      const root = document.getElementById("ra-player-host")?.shadowRoot;
      const pp = root?.getElementById("playback-phase-val")?.textContent || "";
      if (/playback_done|playback done/i.test(pp)) break;
    }
    return Array.from(seen);
  });

  console.log("---- words that lit up during the read ----");
  console.log(lit.sort().join("\n"));

  // Expose the highlighter's wordList + the queue's alignment so we can see
  // exactly what's stamped versus what the audio expected to play.
  const diag = await page.evaluate(() => {
    const NS = (window as any).__ReadAloud;
    // No public accessor — peek via the closure side-effect of setActive on
    // each idx. We can't reach the orchestrator's `highlighter` from here,
    // so instead read CSS.highlights snapshots while iterating idxs 0..N.
    const out: any[] = [];
    const hl = (window as any).CSS.highlights.get("ra-active-word");
    if (hl) {
      for (const r of Array.from(hl) as Range[]) out.push({ text: r.toString() });
    }
    return out;
  });
  console.log("active-highlight snapshot at end:", JSON.stringify(diag));

  // The two specific tokens the user reports as never lighting up.
  expect(lit).toContain("2.0.0");
  expect(lit).toContain("—");

  await ctx.close();
});
