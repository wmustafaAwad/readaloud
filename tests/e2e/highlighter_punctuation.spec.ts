// Regression test: the highlighter must NOT wrap pure-punctuation tokens in
// their own ra-word spans. The server (tts_kokoro.py) skips punctuation in
// its word-level alignment, so wrapping it on the DOM side would put
// highlighter globalIdx ahead of audio-queue globalIdx — visually, the active
// word would race ahead of the audio every time the reader passed a "(", ")",
// or "." that sat in its own text node (which happens whenever those
// characters live outside a link/inline element).

import { test, expect, chromium } from "@playwright/test";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO = path.resolve(__dirname, "../..");
const HIGHLIGHTER_JS = path.join(REPO, "extension/content/highlighter.js");

test("Highlighter: punctuation tokens are not wrapped (no index drift)", async () => {
  const browser = await chromium.launch({ headless: false });
  const ctx = await browser.newContext();
  const page = await ctx.newPage();

  // Mimic a Wikipedia-style fragment where the brackets/period live in their
  // OWN text nodes because they sit outside a link. The split looks like:
  //   "or logical operations " | <a>(computation)</a> | ". Modern"
  //                              ^^ all inside one element
  // The link's brackets are inline with "computation" so they stay together;
  // the trailing ". " is its own text node and is the case that was creating
  // the drift.
  await page.setContent(`
<html><body>
<p id="target">or logical operations <a href="#">(computation)</a>. Modern</p>
</body></html>`);

  await page.addScriptTag({ path: HIGHLIGHTER_JS });

  const result = await page.evaluate(() => {
    const H = window.__ReadAloud.Highlighter;
    const h = new H();
    h.setStyles({ enabled: false }, { enabled: true, color: "#fff176", opacity: 0.8 });

    const target = document.getElementById("target")!;
    const range = document.createRange();
    range.selectNodeContents(target);
    const wrappedCount = h.wrapRange(range);

    const spans = Array.from(target.querySelectorAll("span.ra-word"));
    return {
      wrappedCount,
      spanTexts: spans.map((s) => (s as HTMLElement).textContent),
      // What the server's tokenizer would yield: split on whitespace, drop
      // pure-punctuation chunks. (This mirrors tts_kokoro.py's filter.)
      serverWordsExpected: ["or", "logical", "operations", "(computation)", "Modern"],
    };
  });

  // Five alphanumeric-bearing tokens — exactly matching what the server emits.
  // Crucially, the trailing "." between "(computation)" and "Modern" is NOT
  // a span; it's plain text.
  expect(result.wrappedCount).toBe(5);
  expect(result.spanTexts).toEqual([
    "or",
    "logical",
    "operations",
    "(computation)",
    "Modern",
  ]);

  await browser.close();
});

test("Highlighter: standalone bracket as its own text node is not a span either", async () => {
  // The harder case: the "(" and ")" are themselves in separate text nodes,
  // e.g. <span>some text </span>(<a>computation</a>) <span>more</span>.
  const browser = await chromium.launch({ headless: false });
  const ctx = await browser.newContext();
  const page = await ctx.newPage();

  await page.setContent(`
<html><body>
<p id="target">prefix (<a href="#">computation</a>). suffix</p>
</body></html>`);

  await page.addScriptTag({ path: HIGHLIGHTER_JS });

  const result = await page.evaluate(() => {
    const H = window.__ReadAloud.Highlighter;
    const h = new H();
    h.setStyles({ enabled: false }, { enabled: true, color: "#fff176", opacity: 0.8 });

    const target = document.getElementById("target")!;
    const range = document.createRange();
    range.selectNodeContents(target);
    const wrappedCount = h.wrapRange(range);

    const spans = Array.from(target.querySelectorAll("span.ra-word"));
    return {
      wrappedCount,
      spanTexts: spans.map((s) => (s as HTMLElement).textContent),
    };
  });

  // "prefix", "computation", "suffix" — the "(" and ")." don't get spans,
  // so the highlighter's index space matches the server's word indexing.
  expect(result.wrappedCount).toBe(3);
  expect(result.spanTexts).toEqual(["prefix", "computation", "suffix"]);

  await browser.close();
});
