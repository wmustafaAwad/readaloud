// The audio side and the DOM side each carry a per-word index; a divergence
// (a dropped/failed enqueue on one side only) shifts them by a constant, so the
// highlight walks the right cadence on the WRONG paragraph. Defense: the host
// sends the SPOKEN word's text with each clock; the highlighter cross-checks it
// against the DOM word its index points to, and auto-resyncs (by text, near the
// sequential position) when they disagree — never showing a confidently-wrong
// word.

import { test, expect } from "@playwright/test";
import { launchBrowser } from "./launch";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO = path.resolve(__dirname, "../..");
const HIGHLIGHTER_JS = path.join(REPO, "extension/content/highlighter.js");

test("cross-checks spoken text and auto-resyncs a mis-mapped index", async () => {
  const browser = await launchBrowser();
  const page = await (await browser.newContext()).newPage();
  await page.setContent(
    "<p>alpha bravo charlie delta echo foxtrot golf hotel india juliet</p>"
  );
  await page.addScriptTag({ path: HIGHLIGHTER_JS });

  const r = await page.evaluate(() => {
    const H = (window as any).__ReadAloud.Highlighter;
    const p = document.querySelector("p")!;
    const range = document.createRange();
    range.selectNodeContents(p);
    const h = new H();
    h.setStyles({ enabled: false }, { enabled: true, color: "#fff176", opacity: 0.8 });
    h.wrapRange(range);
    const words = "alpha bravo charlie delta echo foxtrot golf hotel india juliet".split(" ");
    h.reconcileWithServerWords(words.map((t: string) => ({ text: t })));

    return {
      aligned: h.setActive(3, "delta"),   // index & text agree -> match
      mis: h.setActive(3, "golf"),        // index says #3, audio says "golf" (#6) -> resync
      gap: h.setActive(3, "zzzznope"),    // spoken word not in DOM -> gap, not a wrong word
      noText: h.setActive(2),             // no spoken text -> honor the index as-is
    };
  });
  await browser.close();

  expect(r.aligned.mode).toBe("match");
  expect(r.aligned.pos).toBe(3);

  expect(r.mis.mode).toBe("resync");
  expect(r.mis.pos).toBe(6);
  expect(r.mis.text).toBe("golf");
  expect(r.mis.delta).toBe(3);

  expect(r.gap.mode).toBe("gap");
  expect(r.gap.pos).toBe(-1);

  expect(r.noText.mode).toBe("idx");
  expect(r.noText.pos).toBe(2);
});
