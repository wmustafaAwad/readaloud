// Regression test: the highlighter must NOT treat pure-punctuation tokens as
// words. The server (tts_kokoro.py) skips punctuation in its word-level
// alignment, so counting it on the DOM side would put the highlighter
// globalIdx ahead of the audio-queue globalIdx — visually, the active word
// would race ahead of the audio every time the reader passed a "(", ")", or
// "." that sat in its own text node.
//
// The highlighter now uses the CSS Custom Highlight API everywhere (no DOM
// mutation), so we assert on the per-word Range list instead of <span>s.

import { test, expect, chromium } from "@playwright/test";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO = path.resolve(__dirname, "../..");
const HIGHLIGHTER_JS = path.join(REPO, "extension/content/highlighter.js");

test("Highlighter: punctuation tokens are not counted as words (no index drift)", async () => {
  const browser = await chromium.launch({ headless: false });
  const ctx = await browser.newContext();
  const page = await ctx.newPage();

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
    const beforeHTML = target.innerHTML;
    const range = document.createRange();
    range.selectNodeContents(target);
    const wrappedCount = h.wrapRange(range);

    return {
      wrappedCount,
      mode: h.mode,
      rangeTexts: h.wordList.map((w: any) => w.range.toString()),
      domUnchanged: beforeHTML === target.innerHTML,
      raSpans: target.querySelectorAll(".ra-word").length,
    };
  });

  // Five word-bearing tokens — exactly matching what the server emits. The
  // trailing "." between "(computation)" and "Modern" is NOT a word.
  expect(result.mode).toBe("css-highlight");
  expect(result.wrappedCount).toBe(5);
  expect(result.rangeTexts).toEqual([
    "or",
    "logical",
    "operations",
    "(computation)",
    "Modern",
  ]);
  expect(result.domUnchanged).toBe(true);
  expect(result.raSpans).toBe(0);

  await browser.close();
});

test("Highlighter: a range INSIDE a single text node still wraps words", async () => {
  // Regression: when the selection's commonAncestorContainer is a text node
  // (a plain paragraph with no child elements — common on X, Wikipedia body
  // paragraphs, etc.), a TreeWalker rooted at it yields nothing and we'd wrap
  // ZERO words. collectTextNodes must handle the text-node case directly.
  const browser = await chromium.launch({ headless: false });
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.setContent(`<html><body><p id="target">alpha beta gamma delta</p></body></html>`);
  await page.addScriptTag({ path: HIGHLIGHTER_JS });

  const result = await page.evaluate(() => {
    const h = new window.__ReadAloud.Highlighter();
    h.setStyles({ enabled: false }, { enabled: true, color: "#fff176", opacity: 0.8 });
    const tn = document.getElementById("target")!.firstChild as Text; // the lone text node
    const range = document.createRange();
    // Range fully inside the text node → commonAncestorContainer is the text node.
    range.setStart(tn, 0);
    range.setEnd(tn, tn.data.length);
    const wrapped = h.wrapRange(range);
    return {
      cacIsText: range.commonAncestorContainer.nodeType === Node.TEXT_NODE,
      wrapped,
      texts: h.wordList.map((w: any) => w.range.toString()),
    };
  });

  expect(result.cacIsText).toBe(true);          // confirms we're exercising the text-node path
  expect(result.wrapped).toBe(4);
  expect(result.texts).toEqual(["alpha", "beta", "gamma", "delta"]);
  await browser.close();
});

test("Highlighter: standalone bracket as its own text node is not a word either", async () => {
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
    return {
      wrappedCount,
      rangeTexts: h.wordList.map((w: any) => w.range.toString()),
    };
  });

  // "prefix", "computation", "suffix" — the "(" and ")." aren't words, so the
  // highlighter's index space matches the server's word indexing.
  expect(result.wrappedCount).toBe(3);
  expect(result.rangeTexts).toEqual(["prefix", "computation", "suffix"]);

  await browser.close();
});
