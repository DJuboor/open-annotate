/**
 * People working in a browser, against the product as it is installed: `just test-e2e`.
 * OA_E2E_BROWSER=webkit is Safari, and firefox is Firefox.
 */
import { defineConfig, type PlaywrightWorkerOptions } from "@playwright/test";

const port = Number(process.env.OA_E2E_PORT ?? 8123);
const browser = (process.env.OA_E2E_BROWSER ??
  "chromium") as PlaywrightWorkerOptions["browserName"];

/**
 * Browsers trust 127.0.0.1 like a site with HTTPS, and this name for the same computer as little as
 * a server in an office without it. There they leave functions out, so people work at that address.
 */
export const WORK_URL = `http://0.0.0.0:${port}`;
/** Browsers trust localhost like a site with HTTPS, which the cookies of a frame need. */
export const SPACE_URL = `http://localhost:${port + 1}`;
const server = { DATABASE_URL: "", OA_LOG_LEVEL: "WARNING", OA_FETCH_MODELS: "false" };
const started = {
  cwd: "../api",
  timeout: 120_000,
  gracefulShutdown: { signal: "SIGTERM", timeout: 15_000 },
} as const;

export default defineConfig({
  testDir: "e2e",
  // A test that passes only the second time has found a bug.
  retries: 0,
  forbidOnly: !!process.env.CI,
  fullyParallel: true,
  workers: process.env.CI ? 2 : 3,
  // The machines of GitHub are slow, and jobs of tests that run at the same time share them.
  timeout: process.env.CI ? 180_000 : 60_000,
  expect: { timeout: process.env.CI ? 45_000 : 10_000 },
  reporter: process.env.CI ? [["github"], ["html", { open: "never" }]] : "list",
  use: {
    browserName: browser,
    baseURL: WORK_URL,
    viewport: { width: 1440, height: 900 },
    actionTimeout: 10_000,
    trace: "retain-on-failure",
  },
  webServer: [
    {
      // An empty folder, so every run starts with an installation that nobody has set up. The shell
      // waits until the server has ended, and removes it.
      command: `data=$(mktemp -d); trap : TERM; OA_DATA_DIR=$data uv run openannotate-server up --port ${port}; rm -rf $data`,
      env: { ...server, OA_PUBLIC_URL: WORK_URL },
      url: `http://127.0.0.1:${port}/readyz`,
      ...started,
    },
    {
      // Hugging Face as far as signing in goes, and an installation that believes to be in a Space.
      command: `uv run python -m tests.providers ${port + 2}`,
      url: `http://localhost:${port + 2}/realms/acme/keys`,
      ...started,
    },
    {
      command: `uv sync -q; data=$(mktemp -d); trap : TERM; HOME=$data uv run --no-sync openannotate-server up --port ${port + 1}; rm -rf $data`,
      env: {
        ...server,
        OA_PUBLIC_URL: SPACE_URL,
        SPACE_ID: "grace/labels",
        SPACE_HOST: "grace-labels.hf.space",
        SPACE_AUTHOR_NAME: "grace",
        SPACE_CREATOR_USER_ID: "maker",
        OPENID_PROVIDER_URL: `http://localhost:${port + 2}/realms/acme`,
        OAUTH_CLIENT_ID: "openannotate",
        OAUTH_CLIENT_SECRET: "s3cret/+ with spaces",
      },
      url: `http://127.0.0.1:${port + 1}/readyz`,
      ...started,
    },
  ],
  projects: [
    { name: "first run", testMatch: "first-run.spec.ts" },
    {
      name: "work",
      testIgnore: ["first-run.spec.ts", "site/**"],
      dependencies: ["first run"],
    },
  ],
});
