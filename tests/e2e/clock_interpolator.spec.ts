import { test, expect } from "@playwright/test";
import { launchBrowser } from "./launch";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO = path.resolve(__dirname, "../..");
const JS = path.join(REPO, "extension/content/clock_interpolator.js");

test("ClockInterpolator advances only while playing and snaps on updates", async () => {
  const browser = await launchBrowser();
  const page = await (await browser.newContext()).newPage();
  await page.goto("about:blank");
  await page.addScriptTag({ path: JS });
  const r = await page.evaluate(() => {
    const CI = (window as any).__ReadAloud.ClockInterpolator;
    const c = new CI();
    let nowMs = 1000;
    c._now = () => nowMs; // deterministic fake clock

    c.update({ mediaPos: 2.0, rate: 1.0, phase: "playing", stamp: nowMs });
    nowMs = 1500; // +0.5s wall
    const playing = c.position(); // 2.0 + 0.5*1.0 = 2.5

    c.update({ mediaPos: 5.0, rate: 2.0, phase: "playing", stamp: nowMs });
    nowMs = 1750; // +0.25s wall at 2x
    const fast = c.position(); // 5.0 + 0.25*2 = 5.5

    c.update({ mediaPos: 5.5, rate: 2.0, phase: "paused", stamp: nowMs });
    nowMs = 3000; // long pause
    const paused = c.position(); // frozen at 5.5

    c.update({ mediaPos: 1.0, rate: 1.0, phase: "playing", stamp: nowMs });
    const seeked = c.position(); // backward seek snaps → 1.0

    return { playing, fast, paused, seeked, phase: c.phase };
  });
  await browser.close();
  expect(r.playing).toBeCloseTo(2.5, 3);
  expect(r.fast).toBeCloseTo(5.5, 3);
  expect(r.paused).toBeCloseTo(5.5, 3);
  expect(r.seeked).toBeCloseTo(1.0, 3);
  expect(r.phase).toBe("playing");
});
