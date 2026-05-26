import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: ".",
  timeout: 180_000,
  fullyParallel: false,
  workers: 1,
  reporter: "list",
  use: {
    headless: false,
    trace: "retain-on-failure",
    video: "retain-on-failure",
  },
});
