import { test, expect } from "@playwright/test";
import { launchExtensionContext } from "./launch";
import path from "node:path";
import { spawn, ChildProcessByStdio } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { Readable } from "node:stream";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, "../..");
const SERVER_URL = "http://127.0.0.1:8788";
let server: ChildProcessByStdio<null, Readable, Readable> | null = null;
test.beforeAll(async () => {
  try { if ((await fetch(`${SERVER_URL}/voices`)).ok) return; } catch {}
  server = spawn(path.join(REPO, ".venv/bin/python"),
    ["-m", "uvicorn", "server.app:app", "--host", "127.0.0.1", "--port", "8788", "--log-level", "warning"],
    { cwd: REPO, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, PYTORCH_ENABLE_MPS_FALLBACK: "1" } });
  for (let i = 0; i < 30; i++) { try { if ((await fetch(`${SERVER_URL}/voices`)).ok) return; } catch {} await new Promise((r) => setTimeout(r, 500)); }
  throw new Error("server did not start");
});
test.afterAll(() => { if (server) server.kill("SIGTERM"); });

const elapsed = (page: any) => page.evaluate(() => {
  const root = document.getElementById("ra-player-host")?.shadowRoot;
  const t = root?.getElementById("time")?.textContent || "";
  const m = t.match(/^(\d+):(\d+)/);
  return m ? parseInt(m[1], 10) * 60 + parseInt(m[2], 10) : -1;
});

test("appended block actually plays (currentTime advances past block A)", async () => {
  test.setTimeout(120_000);
  const ctx = await launchExtensionContext(path.join("/tmp", "ra-append-" + Date.now()));
  const page = await ctx.newPage();
  page.on("console", (m) => { const t = m.text(); if (t.includes("readaloud")) console.log(`[pg] ${t}`); });
  await page.goto("https://example.com/", { waitUntil: "domcontentloaded", timeout: 30_000 });
  await page.waitForFunction(() => document.documentElement.getAttribute("data-readaloud-ready") === "1", null, { timeout: 15_000 });

  // Block A — a few sentences so it's still PLAYING when we append (the common
  // user flow: append while listening, not after it finishes).
  await page.evaluate(() => document.dispatchEvent(new CustomEvent("readaloud:test-start", {
    detail: { text: "The first sentence is here. The second sentence follows it. A third sentence keeps it playing for a while." },
  })));
  await page.waitForFunction(() => !!document.getElementById("ra-player-host"), null, { timeout: 20_000 });
  // Wait until block A's generation is done (so its total is known) — but it is
  // still PLAYING (mid-play append).
  await page.waitForFunction(() => {
    const root = document.getElementById("ra-player-host")?.shadowRoot;
    return /generation done/.test(root?.getElementById("server-phase-val")?.textContent || "");
  }, null, { timeout: 60_000 });
  const totalA = await page.evaluate(() => {
    const root = document.getElementById("ra-player-host")?.shadowRoot;
    const t = root?.getElementById("time")?.textContent || "";
    const m = t.match(/\/\s*(\d+):(\d+)/);
    return m ? parseInt(m[1], 10) * 60 + parseInt(m[2], 10) : -1;
  });
  console.log("block A generation done; totalA=", totalA, "elapsed now=", await elapsed(page));

  // Append block B.
  await page.evaluate(() => document.dispatchEvent(new CustomEvent("readaloud:test-start", { detail: { text: "This is the appended sentence that should also play aloud.", append: true } })));

  // The bug: appended audio never plays → currentTime stays at totalA.
  // Assert currentTime advances past totalA (playback entered block B).
  const resumed = await page.waitForFunction((tA) => {
    const root = document.getElementById("ra-player-host")?.shadowRoot;
    const t = root?.getElementById("time")?.textContent || "";
    const m = t.match(/^(\d+):(\d+)/);
    const cur = m ? parseInt(m[1], 10) * 60 + parseInt(m[2], 10) : -1;
    return cur > tA;
  }, totalA, { timeout: 60_000 }).then(() => true).catch(() => false);

  const finalElapsed = await elapsed(page);
  console.log("after append: resumed=", resumed, "finalElapsed=", finalElapsed);
  await ctx.close();
  expect(resumed).toBe(true);
});
