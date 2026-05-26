// Popup smoke test.
//
// We can't easily test the popup's full happy path through Playwright. When
// Chrome opens the toolbar popup for real, it implicitly grants `activeTab`
// against the tab the user was looking at — that lets the popup call
// chrome.scripting.executeScript / chrome.tabs.sendMessage against that tab.
// When Playwright opens the popup as a regular page, no such grant exists.
// (We can stub chrome.tabs.query to return the content tab id, but scripting
// calls still fail because the permission isn't there.)
//
// What we CAN verify here is the popup-internal flow that doesn't cross
// tabs: clicking 'Read aloud' with no page selection must surface an inline
// error and NOT close the popup. That covers the wiring of the click
// handler, the selection probe, the error path. Everything beyond requires
// manual verification (open Chrome, load extension, select text, click
// toolbar icon, click Read aloud — player should appear).

import { test, expect, chromium } from "@playwright/test";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const EXT = path.resolve(__dirname, "../../extension");

async function loadExtension() {
  const profile = path.join("/tmp", "readaloud-popup-profile-" + Date.now());
  const ctx = await chromium.launchPersistentContext(profile, {
    headless: false,
    args: [
      `--disable-extensions-except=${EXT}`,
      `--load-extension=${EXT}`,
      "--no-first-run",
      "--no-default-browser-check",
    ],
  });
  let sw = ctx.serviceWorkers()[0];
  if (!sw) sw = await ctx.waitForEvent("serviceworker", { timeout: 15_000 });
  const extId = sw.url().split("/")[2];
  return { ctx, extId };
}

test("Popup: 'Read aloud' with no selection shows an inline error", async () => {
  const { ctx, extId } = await loadExtension();
  const tab = await ctx.newPage();
  await tab.setContent("<html><body>nothing selected here</body></html>");

  const popup = await ctx.newPage();
  await popup.goto(`chrome-extension://${extId}/popup/popup.html`);
  await popup.bringToFront();
  await popup.click("#read");

  await popup.waitForFunction(
    () => {
      const e = document.getElementById("err");
      return e && !e.hidden && /select/i.test(e.textContent || "");
    },
    null, { timeout: 5_000 }
  );
  // Popup must still be open (i.e. error path didn't accidentally close it).
  expect(popup.isClosed()).toBe(false);

  await ctx.close();
});

test("Popup: 'Custom read aloud' with no selection shows an inline error", async () => {
  const { ctx, extId } = await loadExtension();
  const tab = await ctx.newPage();
  await tab.setContent("<html><body>still nothing</body></html>");

  const popup = await ctx.newPage();
  await popup.goto(`chrome-extension://${extId}/popup/popup.html`);
  await popup.bringToFront();
  await popup.click("#custom-read");

  await popup.waitForFunction(
    () => {
      const e = document.getElementById("err");
      return e && !e.hidden && /select/i.test(e.textContent || "");
    },
    null, { timeout: 5_000 }
  );
  expect(popup.isClosed()).toBe(false);

  await ctx.close();
});

test("Popup HTML exposes the read/custom-read buttons and Settings link", async () => {
  // Pure static check that the popup ships the controls we wired in popup.js.
  // Catches a regression where the markup drifts away from the script.
  const { ctx, extId } = await loadExtension();
  const popup = await ctx.newPage();
  await popup.goto(`chrome-extension://${extId}/popup/popup.html`);
  const present = await popup.evaluate(() => ({
    read:        !!document.getElementById("read"),
    customRead:  !!document.getElementById("custom-read"),
    settings:    !!document.getElementById("open-options"),
    errorRegion: !!document.getElementById("err"),
  }));
  expect(present).toEqual({
    read: true, customRead: true, settings: true, errorRegion: true,
  });
  await ctx.close();
});
