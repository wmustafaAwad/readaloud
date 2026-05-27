// Defensive reconciliation: highlighter.wordList must end up agreeing with
// the audio queue's globalIdx space, even if wrapRange initially produced
// extra spans (e.g. some future tokenization change or a bug in the
// punctuation filter). After reconcileWithServerWords runs, the intervening
// extra spans must be unwrapped, the remaining spans renumbered 0..N-1, and
// the index space must match what the audio queue would assign.

import { test, expect, chromium } from "@playwright/test";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO = path.resolve(__dirname, "../..");
const HIGHLIGHTER_JS = path.join(REPO, "extension/content/highlighter.js");

test("Highlighter.reconcileWithServerWords drops extra spans and renumbers", async () => {
  const browser = await chromium.launch({ headless: false });
  const ctx = await browser.newContext();
  const page = await ctx.newPage();

  // Construct a DOM that, even with the punctuation-skip fix in place, has
  // explicit non-punctuation tokens that the server would not emit. (Imagine
  // a hypothetical future tokenizer mismatch.)
  await page.setContent(`
<html><body>
<p id="target">alpha beta GARBAGE gamma delta</p>
</body></html>`);
  await page.addScriptTag({ path: HIGHLIGHTER_JS });

  const result = await page.evaluate(() => {
    const H = window.__ReadAloud.Highlighter;
    const h = new H();
    h.setStyles({ enabled: false }, { enabled: true, color: "#fff176", opacity: 0.8 });

    const target = document.getElementById("target")!;
    const range = document.createRange();
    range.selectNodeContents(target);
    const wrappedBefore = h.wrapRange(range);
    const textsBefore = h.wordList.map((w: any) => w.text);

    // Server only knows about alpha, beta, gamma, delta — not GARBAGE.
    const serverWords = [
      { text: "alpha", start: 0,   end: 0.3 },
      { text: "beta",  start: 0.3, end: 0.6 },
      { text: "gamma", start: 0.6, end: 0.9 },
      { text: "delta", start: 0.9, end: 1.2 },
    ];
    const reconcile = h.reconcileWithServerWords(serverWords);

    const textsAfter = h.wordList.map((w: any) => w.text);
    const idxAfter   = h.wordList.map((w: any) => w.idx);
    const rangeTextsAfter = h.wordList.map((w: any) => w.range.toString());
    return { wrappedBefore, textsBefore, reconcile, textsAfter, idxAfter, rangeTextsAfter };
  });

  // Before reconcile: highlighter saw 5 tokens (alpha, beta, GARBAGE, gamma, delta).
  expect(result.wrappedBefore).toBe(5);
  expect(result.textsBefore).toEqual(["alpha", "beta", "GARBAGE", "gamma", "delta"]);

  // After reconcile: GARBAGE dropped, remaining 4 renumbered 0..3.
  expect(result.reconcile.dropped).toBe(1);
  expect(result.reconcile.matched).toBe(4);
  expect(result.textsAfter).toEqual(["alpha", "beta", "gamma", "delta"]);
  expect(result.idxAfter).toEqual([0, 1, 2, 3]);
  expect(result.rangeTextsAfter).toEqual(["alpha", "beta", "gamma", "delta"]);
});

test("Highlighter.reconcileWithServerWords keeps active highlight pointing at the right word", async () => {
  // The whole point of dropping the extra word: after reconcile, calling
  // setActive(2) for the server's 3rd word ("gamma") must highlight the
  // "gamma" range — not the "GARBAGE" that wrapRange originally assigned
  // globalIdx 2 to.
  const browser = await chromium.launch({ headless: false });
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.setContent(`
<html><body>
<p id="target">alpha beta GARBAGE gamma delta</p>
</body></html>`);
  await page.addScriptTag({ path: HIGHLIGHTER_JS });

  const activeText = await page.evaluate(() => {
    const H = window.__ReadAloud.Highlighter;
    const h = new H();
    h.setStyles({ enabled: false }, { enabled: true, color: "#fff176", opacity: 0.8 });
    const range = document.createRange();
    range.selectNodeContents(document.getElementById("target")!);
    h.wrapRange(range);
    h.reconcileWithServerWords([
      { text: "alpha", start: 0,   end: 0.3 },
      { text: "beta",  start: 0.3, end: 0.6 },
      { text: "gamma", start: 0.6, end: 0.9 },
      { text: "delta", start: 0.9, end: 1.2 },
    ]);
    h.setActive(2);
    // CSS Custom Highlight API: the active-word highlight holds exactly the
    // one range we set active.
    const hl = CSS.highlights.get("ra-active-word");
    const ranges = Array.from(hl || []);
    return ranges.length === 1 ? ranges[0].toString() : null;
  });

  expect(activeText).toBe("gamma");
});

test("Highlighter.reconcileWithServerWords: an unmatched server word leaves a gap, not a drift", async () => {
  // The append-misalignment fix. If a server word has no DOM match, the DOM
  // words AFTER it must keep the index matching their server/audio globalIdx —
  // i.e. a gap, not a one-off shift that drifts the rest of the highlight.
  const browser = await chromium.launch({ headless: false });
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  // DOM is MISSING "beta" (only alpha gamma delta present), but the server
  // emits all four words alpha/beta/gamma/delta.
  await page.setContent(`<html><body><p id="target">alpha gamma delta</p></body></html>`);
  await page.addScriptTag({ path: HIGHLIGHTER_JS });

  const result = await page.evaluate(() => {
    const h = new window.__ReadAloud.Highlighter();
    h.setStyles({ enabled: false }, { enabled: true, color: "#fff176", opacity: 0.8 });
    const range = document.createRange();
    range.selectNodeContents(document.getElementById("target")!);
    h.wrapRange(range);
    h.reconcileWithServerWords([
      { text: "alpha", start: 0,   end: 0.3 },
      { text: "beta",  start: 0.3, end: 0.6 }, // server word with NO DOM match
      { text: "gamma", start: 0.6, end: 0.9 },
      { text: "delta", start: 0.9, end: 1.2 },
    ]);
    // Map server/audio globalIdx -> highlighted word text.
    const byIdx: Record<number, string> = {};
    for (const w of h.wordList) byIdx[w.idx] = w.range.toString();
    return byIdx;
  });

  // alpha got server idx 0; beta (idx 1) had no DOM word -> gap; gamma keeps
  // idx 2 (NOT 1), delta keeps idx 3 (NOT 2). So when the audio speaks word 2
  // (gamma), setActive(2) highlights gamma — not delta.
  expect(result[0]).toBe("alpha");
  expect(result[1]).toBeUndefined();   // gap — beta isn't on the page
  expect(result[2]).toBe("gamma");
  expect(result[3]).toBe("delta");
  await browser.close();
});

test("Highlighter.reconcileWithServerWords is incremental across batches", async () => {
  // Server delivers words sentence-by-sentence. The reconciler must keep its
  // cursor across calls so the second batch resumes where the first left off,
  // and any drops in batch 2 must renumber the WHOLE wordList consistently.
  const browser = await chromium.launch({ headless: false });
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.setContent(`
<html><body>
<p id="target">one two three EXTRA four five</p>
</body></html>`);
  await page.addScriptTag({ path: HIGHLIGHTER_JS });

  const result = await page.evaluate(() => {
    const H = window.__ReadAloud.Highlighter;
    const h = new H();
    h.setStyles({ enabled: false }, { enabled: true, color: "#fff176", opacity: 0.8 });
    const range = document.createRange();
    range.selectNodeContents(document.getElementById("target")!);
    h.wrapRange(range);

    // Batch 1: first 3 words. Cursor advances to 3.
    const r1 = h.reconcileWithServerWords([
      { text: "one",   start: 0, end: 0.2 },
      { text: "two",   start: 0.2, end: 0.4 },
      { text: "three", start: 0.4, end: 0.6 },
    ]);
    const after1 = h.wordList.map((w: any) => ({ text: w.text, idx: w.idx }));

    // Batch 2: next 2 words. The DOM still has "EXTRA" between "three" and
    // "four", so reconcile must drop it and renumber 0..4 (not 0..5).
    const r2 = h.reconcileWithServerWords([
      { text: "four", start: 0.6, end: 0.8 },
      { text: "five", start: 0.8, end: 1.0 },
    ]);
    const after2 = h.wordList.map((w: any) => ({ text: w.text, idx: w.idx }));

    return { r1, after1, r2, after2 };
  });

  expect(result.r1).toEqual({ dropped: 0, matched: 3 });
  expect(result.after1).toEqual([
    { text: "one",   idx: 0 },
    { text: "two",   idx: 1 },
    { text: "three", idx: 2 },
    { text: "EXTRA", idx: 3 },
    { text: "four",  idx: 4 },
    { text: "five",  idx: 5 },
  ]);

  expect(result.r2.dropped).toBe(1);
  expect(result.r2.matched).toBe(2); // matched is now the count for THIS call
  expect(result.after2).toEqual([
    { text: "one",   idx: 0 },
    { text: "two",   idx: 1 },
    { text: "three", idx: 2 },
    { text: "four",  idx: 3 },
    { text: "five",  idx: 4 },
  ]);
});
