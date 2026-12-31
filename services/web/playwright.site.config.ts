/**
 * People trying the demo on the public site, which has no server: `just test-site`, after
 * `just build-site`. OA_SITE is where it runs, to test it while it is being worked on.
 */
import { defineConfig } from "@playwright/test";

const { CI, OA_SITE } = process.env;
const built = "http://localhost:8140/";

export default defineConfig({
  testDir: "e2e/site",
  retries: 0,
  forbidOnly: !!CI,
  fullyParallel: true,
  workers: CI ? 2 : 4,
  // The machines of GitHub are slow, and one of the checks opens some 300 pages.
  timeout: CI ? 600_000 : 240_000,
  expect: { timeout: CI ? 45_000 : 10_000 },
  reporter: CI ? [["github"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL: OA_SITE ?? built,
    viewport: { width: 1440, height: 900 },
    actionTimeout: 10_000,
    trace: "retain-on-failure",
  },
  webServer: OA_SITE
    ? undefined
    : {
        command: "npx vite preview --config vite.site.config.ts --port 8140 --strictPort",
        url: built,
      },
});
