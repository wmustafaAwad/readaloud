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

test("Highlighter.reconcileWithServerWords drops alpha extras the server didn't emit", async () => {
  const browser = await chromium.launch({ headless: false });
  const ctx = await browser.newContext();
  const page = await ctx.newPage();

  // DOM has an extra alpha word the server never speaks (mock tokenizer
  // mismatch). After reconcile, the extra alpha must be dropped and the
  // remaining four entries must each carry exactly the matching server idx.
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

    const reconcile = h.reconcileWithServerWords([
      { text: "alpha", start: 0,   end: 0.3 },
      { text: "beta",  start: 0.3, end: 0.6 },
      { text: "gamma", start: 0.6, end: 0.9 },
      { text: "delta", start: 0.9, end: 1.2 },
    ]);

    return {
      wrappedBefore,
      textsBefore,
      reconcile,
      textsAfter: h.wordList.map((w: any) => w.text),
      idxsAfter: h.wordList.map((w: any) => w.idxs.slice()),
      rangeTextsAfter: h.wordList.map((w: any) => w.range.toString()),
    };
  });

  expect(result.wrappedBefore).toBe(5);
  expect(result.textsBefore).toEqual(["alpha", "beta", "GARBAGE", "gamma", "delta"]);

  expect(result.reconcile.dropped).toBe(1);
  expect(result.reconcile.matched).toBe(4);
  expect(result.textsAfter).toEqual(["alpha", "beta", "gamma", "delta"]);
  expect(result.idxsAfter).toEqual([[0], [1], [2], [3]]);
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

test("Highlighter.reconcileWithServerWords: an unmatched alpha server word leaves a gap, not a drift", async () => {
  // An alpha server word with no DOM match and no symbol nearby must NOT shift
  // subsequent matches — beta is unmatched, but gamma still gets server idx 2
  // and delta still gets idx 3. (When a symbol is present, that symbol absorbs
  // — see highlighter_symbols.spec.ts. Here we test the no-symbol fallback.)
  const browser = await chromium.launch({ headless: false });
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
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
      { text: "beta",  start: 0.3, end: 0.6 }, // alpha server word with NO DOM home
      { text: "gamma", start: 0.6, end: 0.9 },
      { text: "delta", start: 0.9, end: 1.2 },
    ]);
    // For each server idx, which DOM range lights up via setActive?
    const lit = (i: number): string | undefined => {
      h.setActive(i);
      const hl = (window as any).CSS.highlights.get("ra-active-word");
      const ranges = Array.from(hl || []) as Range[];
      return ranges.length === 1 ? ranges[0].toString() : undefined;
    };
    return { 0: lit(0), 1: lit(1), 2: lit(2), 3: lit(3) };
  });

  expect(result[0]).toBe("alpha");
  expect(result[1]).toBeUndefined();   // gap — no DOM "beta" and no symbol to absorb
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
    const after1 = h.wordList.map((w: any) => ({ text: w.text, idxs: w.idxs.slice() }));

    // Batch 2: next 2 words. The DOM still has "EXTRA" between "three" and
    // "four", so reconcile must drop it. Stamped idxs reflect the original
    // server-idx space (0..4); EXTRA leaves no entry behind.
    const r2 = h.reconcileWithServerWords([
      { text: "four", start: 0.6, end: 0.8 },
      { text: "five", start: 0.8, end: 1.0 },
    ]);
    const after2 = h.wordList.map((w: any) => ({ text: w.text, idxs: w.idxs.slice() }));

    return { r1, after1, r2, after2 };
  });

  expect(result.r1.matched).toBe(3);
  expect(result.r1.dropped).toBe(0);
  // After batch 1: three reconciled words, plus EXTRA + four + five still un-stamped.
  expect(result.after1).toEqual([
    { text: "one",   idxs: [0] },
    { text: "two",   idxs: [1] },
    { text: "three", idxs: [2] },
    { text: "EXTRA", idxs: []  },
    { text: "four",  idxs: []  },
    { text: "five",  idxs: []  },
  ]);

  expect(result.r2.dropped).toBe(1);
  expect(result.r2.matched).toBe(2);
  // After batch 2: EXTRA dropped, four & five stamped with their server idxs.
  expect(result.after2).toEqual([
    { text: "one",   idxs: [0] },
    { text: "two",   idxs: [1] },
    { text: "three", idxs: [2] },
    { text: "four",  idxs: [3] },
    { text: "five",  idxs: [4] },
  ]);
});
