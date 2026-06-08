// X/Twitter-specific highlighting test.
//
// X renders tweet text as a div[data-testid="tweetText"] containing several
// nested <span>s (one per text run, plus links / emoji). We mimic that DOM
// faithfully and verify the highlighter:
//   1. uses css-highlight mode (no DOM mutation),
//   2. builds one Range per word with the right text,
//   3. produces PAINTABLE ranges — range.getClientRects() must be non-empty,
//      which is the real proxy for "the CSS highlight will actually show",
//   4. installs the ::highlight() rule (adopted stylesheet or <style>),
//   5. setActive(i) highlights exactly the i-th word's range,
//   6. leaves the document content byte-identical.

import { test, expect, chromium } from "@playwright/test";
import { launchBrowser, launchExtensionContext } from "./launch";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO = path.resolve(__dirname, "../..");
const HIGHLIGHTER_JS = path.join(REPO, "extension/content/highlighter.js");

// Faithful-ish tweet markup: nested spans with X's css-* classes and the
// white-space: pre-wrap that X applies, a hashtag link in the middle, and the
// text split across multiple text nodes.
const TWEET_HTML = `
<html><head><style>
  .ra-x-span { white-space: pre-wrap; }
  body { font: 15px/1.3 -apple-system, sans-serif; margin: 0; padding: 16px; }
</style></head>
<body>
<article>
  <div data-testid="tweetText" dir="auto" lang="en" style="text-align:start;">
    <span class="ra-x-span">Building in public is </span><span class="ra-x-span">underrated</span><span class="ra-x-span">. Read this </span><a href="/hashtag/build" dir="ltr">#build</a><span class="ra-x-span"> thread now</span>
  </div>
</article>
</body></html>`;

async function setup() {
  const browser = await launchBrowser();
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.setContent(TWEET_HTML);
  await page.addScriptTag({ path: HIGHLIGHTER_JS });
  return { browser, page };
}

test("X tweet DOM: highlight uses css mode and produces paintable ranges", async () => {
  const { browser, page } = await setup();
  const result = await page.evaluate(() => {
    const H = window.__ReadAloud.Highlighter;
    const h = new H();
    h.setStyles({ enabled: false }, { enabled: true, color: "#fff176", opacity: 0.8 });

    const tweet = document.querySelector('[data-testid="tweetText"]')!;
    const beforeHTML = tweet.innerHTML;

    // Select the whole tweet (mirrors what the content script captures).
    const range = document.createRange();
    range.selectNodeContents(tweet);
    const wrapped = h.wrapRange(range);

    // Each word range must be laid out (paintable). An empty getClientRects()
    // means the CSS highlight would NOT show — the exact X symptom.
    const rangeInfo = h.wordList.map((w: any) => ({
      text: w.range.toString(),
      rects: w.range.getClientRects().length,
      attached: w.range.startContainer.isConnected,
    }));

    const styleInstalled =
      document.adoptedStyleSheets.some((s) =>
        Array.from(s.cssRules).some((r) => r.cssText.includes("highlight(ra-active-word)"))
      ) || !!document.querySelector("style[data-readaloud='1']");

    return {
      mode: h.mode,
      wrapped,
      rangeInfo,
      styleInstalled,
      domUnchanged: beforeHTML === tweet.innerHTML,
    };
  });

  expect(result.mode).toBe("css-highlight");
  // Eleven whitespace-separated tokens. Symbol tokens are now wrapped too —
  // the standalone "." between "underrated" and "Read" gets its own range so
  // its Kokoro-spoken span has a DOM target.
  expect(result.wrapped).toBe(11);
  expect(result.rangeInfo.map((r) => r.text)).toEqual([
    "Building", "in", "public", "is", "underrated",
    ".", "Read", "this", "#build", "thread", "now",
  ]);
  // The load-bearing assertion: every word range is attached AND paintable.
  for (const r of result.rangeInfo) {
    expect(r.attached, `"${r.text}" should be attached`).toBe(true);
    expect(r.rects, `"${r.text}" should have client rects (paintable)`).toBeGreaterThan(0);
  }
  expect(result.styleInstalled).toBe(true);
  expect(result.domUnchanged).toBe(true);

  await browser.close();
});

test("X tweet DOM: setActive highlights the correct word range", async () => {
  const { browser, page } = await setup();
  const observed = await page.evaluate(() => {
    const H = window.__ReadAloud.Highlighter;
    const h = new H();
    h.setStyles({ enabled: false }, { enabled: true, color: "#fff176", opacity: 0.8 });
    const tweet = document.querySelector('[data-testid="tweetText"]')!;
    const range = document.createRange();
    range.selectNodeContents(tweet);
    h.wrapRange(range);

    // Stamp the wordList with server-word idxs (one per visible token —
    // alpha words by text, the "." symbol absorbs nothing in this synthetic
    // batch and so just gets its own idx).
    h.reconcileWithServerWords([
      { text: "Building",   start: 0.0, end: 0.2 },
      { text: "in",         start: 0.2, end: 0.3 },
      { text: "public",     start: 0.3, end: 0.5 },
      { text: "is",         start: 0.5, end: 0.6 },
      { text: "underrated", start: 0.6, end: 0.9 },
      { text: ".",          start: 0.9, end: 1.0 },
      { text: "Read",       start: 1.0, end: 1.2 },
      { text: "this",       start: 1.2, end: 1.3 },
      { text: "#build",     start: 1.3, end: 1.6 },
      { text: "thread",     start: 1.6, end: 1.8 },
      { text: "now",        start: 1.8, end: 2.0 },
    ]);

    const out: { idx: number; text: string; size: number }[] = [];
    for (const i of [0, 4, 5, 8, 10]) {
      h.setActive(i);
      const hl = CSS.highlights.get("ra-active-word");
      const ranges = Array.from(hl || []);
      out.push({ idx: i, text: ranges.length === 1 ? ranges[0].toString() : "", size: hl?.size ?? 0 });
    }
    return out;
  });

  expect(observed).toEqual([
    { idx: 0,  text: "Building",   size: 1 },
    { idx: 4,  text: "underrated", size: 1 },
    { idx: 5,  text: ".",          size: 1 },
    { idx: 8,  text: "#build",     size: 1 },
    { idx: 10, text: "now",        size: 1 },
  ]);

  await browser.close();
});

test("X tweet DOM: selection captured across element boundaries still highlights", async () => {
  // On X the live selection's start/end containers can be ELEMENT nodes (the
  // span boundaries) rather than text nodes, with offsets being child indices.
  // The highlighter must still build valid, paintable word ranges.
  const { browser, page } = await setup();
  const result = await page.evaluate(() => {
    const H = window.__ReadAloud.Highlighter;
    const h = new H();
    h.setStyles({ enabled: false }, { enabled: true, color: "#fff176", opacity: 0.8 });

    const tweet = document.querySelector('[data-testid="tweetText"]')!;
    // Build a range whose boundaries are ELEMENT nodes with child-index offsets.
    const range = document.createRange();
    range.setStart(tweet, 0);                  // before the first span
    range.setEnd(tweet, tweet.childNodes.length); // after the last child
    const wrapped = h.wrapRange(range);

    const paintable = h.wordList.every((w: any) => w.range.getClientRects().length > 0);
    return { wrapped, paintable, texts: h.wordList.map((w: any) => w.range.toString()) };
  });

  expect(result.wrapped).toBeGreaterThanOrEqual(10);
  expect(result.paintable).toBe(true);
  expect(result.texts).toContain("underrated");
  expect(result.texts).toContain("#build");

  await browser.close();
});
