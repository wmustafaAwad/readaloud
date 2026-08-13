// Regression: the speed dropdown "opens and closes itself" during playback.
//
// Root cause: onWordAdvance runs every animation frame (~60fps) and called
// setCurrentTime / setWordCount / setTotalEstimate unconditionally, re-writing
// the bar's textContent every frame. fmtTime rounds to whole seconds, so ~59 of
// 60 writes are identical — but each write still mutates the DOM and relayouts
// the .bar flex line, which relayouts the <select> too. Chromium dismisses a
// native <select> popup whenever the select is relaid-out, so the dropdown can
// never stay open while audio plays.
//
// The fix: the player must not touch the DOM when the rendered value is
// unchanged. This test drives many redundant frames and asserts ZERO DOM
// mutations — i.e. the bar is quiescent between real value changes.

import { test, expect } from "@playwright/test";
import { launchBrowser } from "./launch";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO = path.resolve(__dirname, "../..");
const PLAYER_JS = path.join(REPO, "extension/content/player.js");

test("player bar does not mutate the DOM on redundant per-frame updates", async () => {
  const browser = await launchBrowser();
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.setContent("<html><body></body></html>");
  await page.addScriptTag({ path: PLAYER_JS });

  const mutations = await page.evaluate(() => {
    const P = (window as any).__ReadAloud.Player;
    const p = new P({ placement: "up", initialSpeed: 1, initialVolume: 1 });
    p.mount();
    const root = (document.getElementById("ra-player-host") as any).shadowRoot;

    // Establish a baseline render (whole-second time, a word count, a total).
    p.setCurrentTime(3.0);
    p.setTotalEstimate(12.0);
    p.setWordCount(5);
    p.setPlaybackPhase("playing");

    // takeRecords() drains pending mutations SYNCHRONOUSLY (the observer
    // callback is a microtask that wouldn't have fired inside this evaluate).
    const obs = new MutationObserver(() => {});
    obs.observe(root, { subtree: true, childList: true, characterData: true });
    const drain = () => obs.takeRecords().length;

    drain(); // clear anything from baseline

    // (A) redundant frames: nothing changes at display resolution.
    for (let i = 0; i < 40; i++) {
      p.setCurrentTime(3.0 + i * 0.01); // 3.00..3.39 -> all "0:03"
      p.setTotalEstimate(12.0 + i * 0.005); // still "0:12"
      p.setWordCount(5);
      p.setPlaybackPhase("playing");
    }
    const redundant = drain();

    // Control 1: a real value change SHOULD mutate.
    p.setCurrentTime(9.0); // -> "0:09"
    const realChange = drain();

    obs.disconnect();
    return { redundant, realChange };
  });

  // Redundant frames must not touch the DOM at all (the churn that dismissed
  // the speed <select>); a genuine value change must still render.
  expect(mutations.redundant).toBe(0);
  expect(mutations.realChange).toBeGreaterThan(0);
  await browser.close();
});

test("time and word readouts are fixed-width with tabular numerals (no reflow on tick)", async () => {
  const browser = await launchBrowser();
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.setContent("<html><body></body></html>");
  await page.addScriptTag({ path: PLAYER_JS });

  const styles = await page.evaluate(() => {
    const P = (window as any).__ReadAloud.Player;
    const p = new P({ placement: "up" });
    p.mount();
    const root = (document.getElementById("ra-player-host") as any).shadowRoot;
    const read = (id: string) => {
      const el = root.getElementById(id);
      const cs = getComputedStyle(el);
      return {
        tabular: cs.fontVariantNumeric || (cs as any).fontFeatureSettings || "",
        minWidth: parseFloat(cs.minWidth) || 0,
        display: cs.display,
      };
    };
    return { time: read("time"), words: read("words") };
  });

  // Reserved, tabular-number readouts so a tick never resizes the flex line
  // (which would relayout — and dismiss — the speed <select>).
  expect(styles.time.tabular).toContain("tabular-nums");
  expect(styles.time.minWidth).toBeGreaterThan(0);
  expect(styles.words.tabular).toContain("tabular-nums");
  expect(styles.words.minWidth).toBeGreaterThan(0);
  await browser.close();
});
