import { test, expect } from "@playwright/test";
import { launchExtensionContext } from "./launch";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

test("service worker creates a single offscreen document idempotently", async () => {
  const profile = path.join("/tmp", "readaloud-offscreen-" + Date.now());
  const ctx = await launchExtensionContext(profile);
  let sw = ctx.serviceWorkers()[0];
  if (!sw) sw = await ctx.waitForEvent("serviceworker", { timeout: 15_000 });

  // Call ensureOffscreen twice CONCURRENTLY — the in-flight-promise guard must
  // collapse them onto one creation and never throw "Only a single offscreen
  // document". A third call after settle must be a no-op (still one doc).
  const result = await sw.evaluate(async () => {
    const ensure = (globalThis as any).__raEnsureOffscreen as () => Promise<void>;
    let err = null;
    try {
      await Promise.all([ensure(), ensure()]);
      await ensure(); // after settle — should reuse, not recreate
    } catch (e) { err = String(e); }
    const ctxs = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
    // Confirm the doc is actually live by pinging it.
    const ping = await chrome.runtime.sendMessage({ type: "ra-offscreen:ping" }).catch((e) => String(e));
    return { err, count: ctxs.length, ping };
  });

  expect(result.err).toBeNull();
  expect(result.count).toBe(1); // exactly one offscreen document
  expect((result.ping as any)?.ok).toBe(true); // and it's live
  await ctx.close();
});
