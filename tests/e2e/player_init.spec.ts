// The player UI must initialize its speed dropdown and volume slider from
// the opts passed at construction time. This is the load-bearing piece for
// persisting playback preferences across reads — content.js reads
// playback_speed / playback_volume from chrome.storage and threads them
// here.

import { test, expect, chromium } from "@playwright/test";
import { launchBrowser, launchExtensionContext } from "./launch";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO = path.resolve(__dirname, "../..");
const PLAYER_JS = path.join(REPO, "extension/content/player.js");

test("Player reflects initialSpeed and initialVolume in its controls", async () => {
  const browser = await launchBrowser();
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.setContent("<html><body></body></html>");
  await page.addScriptTag({ path: PLAYER_JS });

  const result = await page.evaluate(() => {
    const P = window.__ReadAloud.Player;
    const p = new P({
      placement: "up",
      initialSpeed: 1.5,
      initialVolume: 0.7,
    });
    p.mount();
    const root = document.getElementById("ra-player-host").shadowRoot;
    return {
      speed: root.getElementById("speed").value,
      volume: root.getElementById("vol").value,
    };
  });

  expect(result.speed).toBe("1.5");
  expect(result.volume).toBe("0.7");
  await browser.close();
});

test("Player falls back to defaults when no initial values are provided", async () => {
  const browser = await launchBrowser();
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.setContent("<html><body></body></html>");
  await page.addScriptTag({ path: PLAYER_JS });

  const result = await page.evaluate(() => {
    const P = window.__ReadAloud.Player;
    const p = new P({ placement: "up" });
    p.mount();
    const root = document.getElementById("ra-player-host").shadowRoot;
    return {
      speed: root.getElementById("speed").value,
      volume: root.getElementById("vol").value,
    };
  });

  // HTML defaults: speed=1, volume=1 (from the markup).
  expect(result.speed).toBe("1");
  expect(result.volume).toBe("1");
  await browser.close();
});

test("Player snaps an off-step initialSpeed to the nearest dropdown option", async () => {
  const browser = await launchBrowser();
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.setContent("<html><body></body></html>");
  await page.addScriptTag({ path: PLAYER_JS });

  const result = await page.evaluate(() => {
    const P = window.__ReadAloud.Player;
    const p = new P({ placement: "up", initialSpeed: 1.4 });
    p.mount();
    const root = document.getElementById("ra-player-host").shadowRoot;
    return root.getElementById("speed").value;
  });

  // 1.4 is closest to 1.5 among {1, 1.25, 1.5, 1.75, 2, 2.25, 2.5}.
  expect(result).toBe("1.5");
  await browser.close();
});
