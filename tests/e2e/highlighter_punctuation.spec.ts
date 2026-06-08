// Contract: the highlighter wraps EVERY non-whitespace source token (alpha
// AND symbol). Kokoro speaks symbols like "→" / "&" / "(" with real audio
// and timing, so a DOM range is needed for each so the highlight tracks the
// audio. Alpha tokens match server words by text; symbol tokens absorb
// whatever the server emitted at their position. See `reconcileWithServerWords`.
//
// (Previous version of these tests asserted the OPPOSITE — that punctuation
// was NOT wrapped — based on the older design that dropped symbols on both
// sides in lockstep. That created an alignment gap during which Kokoro was
// speaking but no DOM entry was lit; fixed in the symbol-as-first-class change.)

import { test, expect, chromium } from "@playwright/test";
import { launchBrowser, launchExtensionContext } from "./launch";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO = path.resolve(__dirname, "../..");
const HIGHLIGHTER_JS = path.join(REPO, "extension/content/highlighter.js");

test("Highlighter: every non-whitespace source token is wrapped (alpha + symbol)", async () => {
  const browser = await launchBrowser();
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
      entries: h.wordList.map((w: any) => ({
        text: w.range.toString(),
        isSymbol: w.isSymbol,
      })),
      domUnchanged: beforeHTML === target.innerHTML,
      raSpans: target.querySelectorAll(".ra-word").length,
    };
  });

  // Six whitespace-separated tokens. "(computation)" is one token containing
  // alnum (alpha). The standalone "." between ")" and "Modern" is a symbol.
  expect(result.mode).toBe("css-highlight");
  expect(result.entries).toEqual([
    { text: "or",             isSymbol: false },
    { text: "logical",        isSymbol: false },
    { text: "operations",     isSymbol: false },
    { text: "(computation)",  isSymbol: false },
    { text: ".",              isSymbol: true },
    { text: "Modern",         isSymbol: false },
  ]);
  expect(result.wrappedCount).toBe(6);
  expect(result.domUnchanged).toBe(true);
  expect(result.raSpans).toBe(0);

  await browser.close();
});

test("Highlighter: a range INSIDE a single text node still wraps words", async () => {
  // Regression: when the selection's commonAncestorContainer is a text node
  // (a plain paragraph with no child elements — common on X, Wikipedia body
  // paragraphs, etc.), a TreeWalker rooted at it yields nothing and we'd wrap
  // ZERO words. collectTextNodes must handle the text-node case directly.
  const browser = await launchBrowser();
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

test("Highlighter: a standalone bracket in its own text node is wrapped as a symbol", async () => {
  const browser = await launchBrowser();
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
      entries: h.wordList.map((w: any) => ({
        text: w.range.toString(),
        isSymbol: w.isSymbol,
      })),
    };
  });

  // Five whitespace-separated tokens: "prefix", "(", "computation", ").", "suffix".
  // "(" alone is a symbol; ")." has alnum-free chars but is mixed via the
  // anchor end + period — the period after ")" is attached so ")." is one
  // token that contains no alnum → also a symbol.
  expect(result.wrappedCount).toBe(5);
  expect(result.entries).toEqual([
    { text: "prefix",      isSymbol: false },
    { text: "(",           isSymbol: true },
    { text: "computation", isSymbol: false },
    { text: ").",          isSymbol: true },
    { text: "suffix",      isSymbol: false },
  ]);

  await browser.close();
});
