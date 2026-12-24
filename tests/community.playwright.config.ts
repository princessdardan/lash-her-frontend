import { defineConfig, devices } from "@playwright/test";

const isolatedAcademy = process.env.COMMUNITY_E2E_ACADEMY_PROFILE === "1";

export default defineConfig({
  testDir: ".",
  testMatch: "community.e2e.ts",
  workers: 1,
  reporter: "list",
  // The Academy fixture compiles routes on a cold, CPU-limited staging host.
  timeout: isolatedAcademy ? 750_000 : 120_000,
  ...(isolatedAcademy && { expect: { timeout: 60_000 } }),
  use: {
    ...devices["Desktop Chrome"],
    channel: process.env.COMMUNITY_E2E_PINNED_CHROMIUM === "1" ? "chromium" : "chrome",
    actionTimeout: isolatedAcademy ? 90_000 : 15_000,
    ...(isolatedAcademy && { navigationTimeout: 120_000 }),
    baseURL: "http://127.0.0.1:3120",
  },
});
