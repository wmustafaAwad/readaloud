// Symbol tokens (→, —, etc.) are SPOKEN by Kokoro but currently dropped on both
// the server (pure-punctuation alnum filter) and the client (`if (!/[\p{L}\p{N}]/`).
// User-visible bug: paragraphs with "→" play "right arrow" audio while the
// highlight goes dark during that ~0.4s span — repeated for every symbol.
//
// Contract this test enforces ("any spoken token is highlighted, and vice
// versa"): every word in the server stream lands on a wordList entry. Symbol
// DOM tokens are wrapped and can absorb 1+ server idxs (so the same "→" range
// stays lit through "right"+"arrow" if Kokoro expands it).
//
// Two cases:
//   (a) Kokoro emits ONE token with text="→" — server idx S maps to the "→"
//       DOM range.
//   (b) Kokoro hypothetically expands to ["right","arrow"] — both server idxs
//       map to the SAME "→" DOM range.

import { test, expect, chromium } from "@playwright/test";
import { launchBrowser, launchExtensionContext } from "./launch";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO = path.resolve(__dirname, "../..");
const HL = path.join(REPO, "extension/content/highlighter.js");

test("Highlighter: symbol token absorbs the Kokoro-emitted '→' token", async () => {
  const browser = await launchBrowser();
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.setContent(`<html><body><p id="t">Read 02 → 06 then.</p></body></html>`);
  await page.addScriptTag({ path: HL });

  const r = await page.evaluate(() => {
    const h = new (window as any).__ReadAloud.Highlighter();
    h.setStyles({ enabled: false }, { enabled: true, color: "#fff176", opacity: 0.8 });
    const r = document.createRange();
    r.selectNodeContents(document.getElementById("t")!);
    const wrapped = h.wrapRange(r);
    const wrappedTexts = h.wordList.map((w: any) => w.range.toString());
    // Kokoro emits: Read, 02, →, 06, then, .  (six tokens with their own timings).
    h.reconcileWithServerWords([
      { text: "Read", start: 0.0, end: 0.5 },
      { text: "02",   start: 0.5, end: 0.75 },
      { text: "→",    start: 0.75, end: 1.2 },
      { text: "06",   start: 1.2, end: 1.5 },
      { text: "then", start: 1.5, end: 2.0 },
      { text: ".",    start: 2.0, end: 2.2 },
    ]);
    // For each server idx 0..5, which DOM range lights up?
    const litPerIdx: { idx: number; lit: string }[] = [];
    for (let i = 0; i < 6; i++) {
      h.setActive(i);
      const hl = (window as any).CSS.highlights.get("ra-active-word");
      const ranges = Array.from(hl || []) as Range[];
      litPerIdx.push({
        idx: i,
        lit: ranges.length === 1 ? ranges[0].toString() : `(none/${ranges.length})`,
      });
    }
    return { wrapped, wrappedTexts, litPerIdx };
  });

  // Symbols must be wrapped — the "→" token has a DOM range.
  expect(r.wrappedTexts).toContain("→");

  // Every server idx lights up SOME DOM range. The "→" lights its own symbol
  // range (the bug fix). The trailing "." can't have a separate symbol range
  // — the DOM whitespace tokenizer fused it into "then." — so it attaches to
  // the previous alpha entry so its brief audio still highlights something.
  expect(r.litPerIdx).toEqual([
    { idx: 0, lit: "Read" },
    { idx: 1, lit: "02" },
    { idx: 2, lit: "→" },       // ← fixed: previously dark
    { idx: 3, lit: "06" },
    { idx: 4, lit: "then." },
    { idx: 5, lit: "then." },   // trailing "." inherits the previous word's range
  ]);
  await browser.close();
});

test("Highlighter: one DOM symbol absorbs MULTIPLE server tokens (hypothetical '→' → right,arrow expansion)", async () => {
  const browser = await launchBrowser();
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.setContent(`<html><body><p id="t">Read 02 → 06 then.</p></body></html>`);
  await page.addScriptTag({ path: HL });

  const r = await page.evaluate(() => {
    const h = new (window as any).__ReadAloud.Highlighter();
    h.setStyles({ enabled: false }, { enabled: true, color: "#fff176", opacity: 0.8 });
    const r = document.createRange();
    r.selectNodeContents(document.getElementById("t")!);
    h.wrapRange(r);
    // Hypothetical: Kokoro expands the symbol into two alpha tokens.
    h.reconcileWithServerWords([
      { text: "Read",  start: 0.0, end: 0.5 },
      { text: "02",    start: 0.5, end: 0.75 },
      { text: "right", start: 0.75, end: 0.95 },
      { text: "arrow", start: 0.95, end: 1.2 },
      { text: "06",    start: 1.2, end: 1.5 },
      { text: "then",  start: 1.5, end: 2.0 },
    ]);
    // Both "right" (idx 2) and "arrow" (idx 3) must light the "→" DOM range.
    const litFor = (i: number) => {
      h.setActive(i);
      const hl = (window as any).CSS.highlights.get("ra-active-word");
      const ranges = Array.from(hl || []) as Range[];
      return ranges.length === 1 ? ranges[0].toString() : "(none)";
    };
    return {
      lit2: litFor(2),
      lit3: litFor(3),
      lit4: litFor(4),
    };
  });

  expect(r.lit2).toBe("→");
  expect(r.lit3).toBe("→");
  expect(r.lit4).toBe("06");
  await browser.close();
});
