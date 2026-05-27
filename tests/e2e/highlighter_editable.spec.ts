// On contentEditable / textarea / input surfaces, wrapRange must NOT mutate
// the DOM — rich-text editors (Notion's ProseMirror, Google Docs, etc.) treat
// arbitrary mutations as user input and either corrupt the document or undo
// the edit, deleting surrounding text.
//
// On those surfaces the highlighter falls back to the CSS Custom Highlight
// API. It registers a Highlight under "ra-active-word" + (optionally) "ra-full-text",
// drops a <style> into <head> with ::highlight() rules, and updates the
// Highlight's range set as setActive(idx) is called.

import { test, expect, chromium } from "@playwright/test";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO = path.resolve(__dirname, "../..");
const HIGHLIGHTER_JS = path.join(REPO, "extension/content/highlighter.js");

test("contentEditable: wrapRange does not mutate the document", async () => {
  const browser = await chromium.launch({ headless: false });
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.setContent(`
<html><body>
<div id="target" contenteditable="true">alpha beta gamma delta epsilon</div>
</body></html>`);
  await page.addScriptTag({ path: HIGHLIGHTER_JS });

  const result = await page.evaluate(() => {
    const H = window.__ReadAloud.Highlighter;
    const h = new H();
    h.setStyles({ enabled: false }, { enabled: true, color: "#fff176", opacity: 0.8 });
    const target = document.getElementById("target")!;
    const beforeHTML = target.innerHTML;
    const beforeText = target.textContent;

    const range = document.createRange();
    range.selectNodeContents(target);
    const wrappedCount = h.wrapRange(range);

    return {
      wrappedCount,
      mode: h.mode,
      // The DOM inside the editable must be byte-identical to before.
      htmlUnchanged: beforeHTML === target.innerHTML,
      textUnchanged: beforeText === target.textContent,
      // No spans were inserted anywhere on the page.
      raSpansAnywhere: document.querySelectorAll(".ra-word").length,
      // CSS.highlights registry got our Highlight.
      hasActiveHighlight: !!(CSS.highlights && CSS.highlights.get("ra-active-word")),
      // The injected <style> targets ::highlight(ra-active-word).
      styleInjected: !!document.querySelector("style[data-readaloud='1']"),
    };
  });

  expect(result.wrappedCount).toBe(5);
  expect(result.mode).toBe("css-highlight");
  expect(result.htmlUnchanged).toBe(true);
  expect(result.textUnchanged).toBe(true);
  expect(result.raSpansAnywhere).toBe(0);
  expect(result.hasActiveHighlight).toBe(true);
  expect(result.styleInjected).toBe(true);

  await browser.close();
});

test("contentEditable: setActive(idx) moves the highlighted range correctly", async () => {
  const browser = await chromium.launch({ headless: false });
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.setContent(`
<html><body>
<div id="target" contenteditable="true">alpha beta gamma delta</div>
</body></html>`);
  await page.addScriptTag({ path: HIGHLIGHTER_JS });

  const result = await page.evaluate(() => {
    const H = window.__ReadAloud.Highlighter;
    const h = new H();
    h.setStyles({ enabled: false }, { enabled: true, color: "#fff176", opacity: 0.8 });
    const target = document.getElementById("target")!;
    const range = document.createRange();
    range.selectNodeContents(target);
    h.wrapRange(range);

    const observed: { idx: number; size: number; text: string }[] = [];
    for (const i of [0, 1, 2, 3]) {
      h.setActive(i);
      const hl = CSS.highlights.get("ra-active-word");
      const ranges = Array.from(hl || []);
      const text = ranges.length === 1 ? ranges[0].toString() : "";
      observed.push({ idx: i, size: hl?.size ?? 0, text });
    }
    return observed;
  });

  expect(result).toEqual([
    { idx: 0, size: 1, text: "alpha" },
    { idx: 1, size: 1, text: "beta" },
    { idx: 2, size: 1, text: "gamma" },
    { idx: 3, size: 1, text: "delta" },
  ]);

  await browser.close();
});

test("contentEditable: cleanup unregisters highlights and removes injected style", async () => {
  const browser = await chromium.launch({ headless: false });
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.setContent(`
<html><body>
<div id="target" contenteditable="true">alpha beta gamma</div>
</body></html>`);
  await page.addScriptTag({ path: HIGHLIGHTER_JS });

  const result = await page.evaluate(() => {
    const H = window.__ReadAloud.Highlighter;
    const h = new H();
    h.setStyles({ enabled: false }, { enabled: true, color: "#fff176", opacity: 0.8 });
    const target = document.getElementById("target")!;
    const range = document.createRange();
    range.selectNodeContents(target);
    h.wrapRange(range);
    h.setActive(1);
    const had = !!CSS.highlights.get("ra-active-word");
    const styleBefore = !!document.querySelector("style[data-readaloud='1']");
    h.cleanup();
    const has = !!CSS.highlights.get("ra-active-word");
    const styleAfter = !!document.querySelector("style[data-readaloud='1']");
    return { had, has, styleBefore, styleAfter, mode: h.mode };
  });

  expect(result.had).toBe(true);
  expect(result.styleBefore).toBe(true);
  expect(result.has).toBe(false);
  expect(result.styleAfter).toBe(false);
  expect(result.mode).toBe(null);

  await browser.close();
});

test("Non-editable surface also uses css-highlight (no DOM mutation anywhere)", async () => {
  // We use the CSS Custom Highlight API on ALL surfaces now — not just
  // editable ones — so the highlight survives React/SPA re-renders (X/Twitter
  // etc.). A plain <p> must therefore also stay unmutated.
  const browser = await chromium.launch({ headless: false });
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.setContent(`
<html><body>
<p id="target">alpha beta gamma</p>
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
    const wrapped = h.wrapRange(range);
    return {
      mode: h.mode,
      wrapped,
      spans: target.querySelectorAll(".ra-word").length,
      domUnchanged: beforeHTML === target.innerHTML,
      hasActiveHighlight: !!(CSS.highlights && CSS.highlights.get("ra-active-word")),
    };
  });

  expect(result.mode).toBe("css-highlight");
  expect(result.wrapped).toBe(3);
  expect(result.spans).toBe(0);
  expect(result.domUnchanged).toBe(true);
  expect(result.hasActiveHighlight).toBe(true);

  await browser.close();
});
