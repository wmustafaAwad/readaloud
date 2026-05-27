// PDF.js viewer: renders a PDF with a real, selectable text layer, and the
// ReadAloud engine highlights words on it.
//
// We serve the bundled fixture.pdf to the viewer's fetch via route
// interception (so no file:// access is needed in CI), open the viewer page,
// confirm the text layer rendered, then drive the REAL trigger path
// (chrome.tabs.sendMessage from the service worker, exactly what the context
// menu / popup do) and assert the active-word CSS highlight lands on the text
// layer.

import { test, expect, chromium } from "@playwright/test";
import path from "node:path";
import fs from "node:fs";
import { spawn, ChildProcessByStdio } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { Readable } from "node:stream";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const EXT = path.resolve(__dirname, "../../extension");
const REPO = path.resolve(__dirname, "../..");
const PDF_BYTES = fs.readFileSync(path.join(__dirname, "fixture.pdf"));
const SERVER_URL = "http://127.0.0.1:8788";
const PDF_FETCH_URL = "https://ra.test/fixture.pdf";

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

test("PDF viewer renders a text layer and highlights words during read", async () => {
  const profile = path.join("/tmp", "readaloud-pdf-" + Date.now());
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
  const extId = sw.url().split("/")[2];

  const page = await ctx.newPage();
  page.on("console", (m) => { const t = m.text(); if (t.includes("readaloud") || t.includes("pdf")) console.log(`[page-${m.type()}] ${t}`); });

  // Serve the fixture PDF bytes to the viewer's fetch.
  await page.route(PDF_FETCH_URL, (route) =>
    route.fulfill({ status: 200, contentType: "application/pdf", body: PDF_BYTES })
  );

  await page.goto(
    `chrome-extension://${extId}/pdfviewer/viewer.html?file=${encodeURIComponent(PDF_FETCH_URL)}`,
    { waitUntil: "domcontentloaded", timeout: 30_000 }
  );

  // Wait for pages + text layer to render.
  await page.waitForFunction(
    () => document.documentElement.getAttribute("data-ra-pdf-ready") === "1",
    null, { timeout: 60_000 }
  );

  // The text layer must contain real, selectable spans with text.
  const textInfo = await page.evaluate(() => {
    const spans = Array.from(document.querySelectorAll(".textLayer span"));
    const withText = spans.filter((s) => (s.textContent || "").trim().length > 0);
    const sample = withText.slice(0, 12).map((s) => s.textContent).join(" ").replace(/\s+/g, " ").trim();
    return { spanCount: withText.length, sample };
  });
  expect(textInfo.spanCount).toBeGreaterThan(5);
  expect(textInfo.sample.length).toBeGreaterThan(10);

  // Build a short phrase that actually exists in the text layer to read.
  const phrase = textInfo.sample.split(" ").slice(0, 6).join(" ");

  // Drive the REAL trigger: send {cmd:start} to the viewer tab from the service
  // worker — exactly what the context menu / popup do. This proves
  // chrome.tabs.sendMessage reaches the extension-page content scripts.
  const sent = await sw.evaluate(async (arg) => {
    const { phrase } = arg;
    // The viewer is the active tab (just navigated). In the real flow the
    // context menu / popup hand background the tab.id directly; tab URLs aren't
    // visible to the SW without the "tabs" permission, so we target by active.
    const [viewer] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (!viewer?.id) return { ok: false, reason: "no active tab" };
    const settings = {
      word_highlight: { enabled: true, color: "#fff176", opacity: 0.8 },
      full_highlight: { enabled: false, color: "#b3e5fc", opacity: 0.25 },
      player_location: "below",
      num_initial_sentences: 3,
      voice: "af_heart",
      model: "kokoro",
      sentence_delimiter: ".",
      max_sentence_word_count: 50,
      server_url: "http://127.0.0.1:8788",
      playback_speed: 1.0,
      playback_volume: 1.0,
    };
    try {
      await chrome.tabs.sendMessage(viewer.id, { cmd: "start", text: phrase, settings, custom: false });
      return { ok: true };
    } catch (e) {
      return { ok: false, reason: String(e) };
    }
  }, { phrase });
  expect(sent.ok, "service worker -> viewer sendMessage: " + (sent.reason || "")).toBe(true);

  // Player mounts on the viewer page.
  await page.waitForFunction(() => !!document.getElementById("ra-player-host"), null, { timeout: 20_000 });

  // The active-word CSS highlight should land on the text layer once audio plays.
  await page.waitForFunction(
    () => {
      const hl = (window as any).CSS?.highlights?.get("ra-active-word");
      return hl && hl.size > 0;
    },
    null, { timeout: 90_000 }
  );

  // And the highlighted range must be inside the text layer (i.e. over the PDF).
  const inTextLayer = await page.evaluate(() => {
    const hl = (window as any).CSS.highlights.get("ra-active-word");
    const range = Array.from(hl)[0] as Range;
    let node: Node | null = range.startContainer;
    while (node) {
      if (node instanceof HTMLElement && node.classList?.contains("textLayer")) return true;
      node = node.parentNode;
    }
    return false;
  });
  expect(inTextLayer).toBe(true);

  await ctx.close();
});
