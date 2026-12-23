import { defineConfig, devices } from "@playwright/test";

const isolatedAcademy = process.env.COMMUNITY_E2E_ACADEMY_PROFILE === "1";

export default defineConfig({
  testDir: ".",
  testMatch: "community.e2e.ts",
  workers: 1,
  reporter: "list",
  // This fixture starts with an empty Next.js development compilation cache.
  timeout: isolatedAcademy ? 300_000 : 120_000,
  ...(isolatedAcademy && { expect: { timeout: 20_000 } }),
  use: {
    ...devices["Desktop Chrome"],
    channel: process.env.COMMUNITY_E2E_PINNED_CHROMIUM === "1" ? "chromium" : "chrome",
    actionTimeout: isolatedAcademy ? 45_000 : 15_000,
    ...(isolatedAcademy && { navigationTimeout: 45_000 }),
    baseURL: "http://127.0.0.1:3120",
  },
});
