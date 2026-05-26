import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: ".",
  timeout: 180_000,
  fullyParallel: false,
  workers: 1,
  // HTMLAudioElement startup latency in headed Chromium occasionally trips
  // tight timing assertions; one retry absorbs those transient blips without
  // masking real regressions (a true break fails both attempts).
  retries: 1,
  reporter: "list",
  use: {
    headless: false,
    trace: "retain-on-failure",
    video: "retain-on-failure",
  },
});
