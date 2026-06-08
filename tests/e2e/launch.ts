// Centralized browser launch for the e2e suite.
//
// By default the browser runs in Chromium's NEW headless mode (`--headless=new`):
// no window is shown at all, so test runs never steal focus or follow you across
// screens. Set HEADED=1 to get a real, visible window for debugging:
//
//     HEADED=1 npx playwright test speed_and_nav
//
// Why the slightly odd `headless: false` + `--headless=new` combo, rather than
// `headless: true`? Plain old headless does NOT load MV3 extensions — the
// background service worker never registers — which breaks every extension test.
// The new headless mode DOES support extensions (and real <audio> playback),
// but Playwright only selects it when we pass the flag ourselves with
// headless:false. Verified on Chromium 1223 / Playwright 1.60.

import { chromium, type Browser, type BrowserContext } from "@playwright/test";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Absolute path to the unpacked extension. */
export const EXTENSION_DIR = path.resolve(__dirname, "../../extension");

const HEADED = process.env.HEADED === "1" || process.env.HEADED === "true";

// When not HEADED, request the new headless mode explicitly (invisible window,
// but extensions + audio still work). When HEADED, pass nothing here so a real
// window is shown.
const invisibleArgs = HEADED ? [] : ["--headless=new"];

// Audio playback during tests is silenced by muting the browser INSTANCE's
// output via Chromium's --mute-audio. This affects only this test Chromium —
// not your device volume, not your real Chrome, not other apps — and crucially
// it does NOT stop playback: the media clock still advances and `ended` still
// fires, so audio-dependent tests keep passing. You just don't hear it (the
// headless suite plays audio with no window, which is otherwise eerie).
//
// Default: muted when headless (automated runs), audible when HEADED (you're
// watching and may want to hear it). Override either way with MUTE=1 / MUTE=0.
const muteEnv = process.env.MUTE;
const MUTE =
  muteEnv === "1" || muteEnv === "true"
    ? true
    : muteEnv === "0" || muteEnv === "false"
      ? false
      : !HEADED;
const muteArgs = MUTE ? ["--mute-audio"] : [];

/** Launch a plain browser (used by the pure-logic / AudioQueue unit tests).
 *  Autoplay is unblocked so <audio> plays without a user gesture; harmless for
 *  tests that don't use audio. */
export function launchBrowser(extraArgs: string[] = []): Promise<Browser> {
  return chromium.launch({
    headless: false,
    args: [...invisibleArgs, ...muteArgs, "--autoplay-policy=no-user-gesture-required", ...extraArgs],
  });
}

/** Launch a persistent context with the ReadAloud extension loaded (used by the
 *  end-to-end tests). Bakes in the standard extension/PNA/autoplay flags. */
export function launchExtensionContext(
  profile: string,
  extraArgs: string[] = []
): Promise<BrowserContext> {
  return chromium.launchPersistentContext(profile, {
    headless: false,
    args: [
      ...invisibleArgs,
      ...muteArgs,
      `--disable-extensions-except=${EXTENSION_DIR}`,
      `--load-extension=${EXTENSION_DIR}`,
      "--autoplay-policy=no-user-gesture-required",
      "--disable-features=BlockInsecurePrivateNetworkRequests,PrivateNetworkAccessSendPreflights",
      "--no-first-run",
      "--no-default-browser-check",
      ...extraArgs,
    ],
  });
}
