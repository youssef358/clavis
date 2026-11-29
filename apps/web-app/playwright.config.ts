import { defineConfig, devices } from "@playwright/test";
import {
  API_ORIGIN,
  CHAT_ORIGIN,
  LEGAL_CONTACT_EMAIL,
  WEB_ORIGIN,
  WEB_PORT,
} from "./test/browser/ports";

/** A small phone: the narrowest width the layouts are made for. */
const PHONE = { ...devices["Pixel 7"], viewport: { width: 360, height: 780 } };

/**
 * Browser tests (test/browser/*.spec.ts): Chromium against `next start` on the last build, in
 * front of a stub api-service and a stub chat service (test/browser/stub-api.ts, stub-chat.ts).
 * No .env, no database, no api-service, no chat service and no network. Build first, for the
 * stubs' addresses (test/browser/ports.ts), then run
 * `pnpm --filter @clavis/web-app test:browser`. Screenshots and the report land in
 * .cache/browser/, which git, Prettier and ESLint skip.
 */
export default defineConfig({
  testDir: "test/browser",
  testMatch: "**/*.spec.ts",
  outputDir: ".cache/browser/results",
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  reporter: [["list"], ["html", { outputFolder: ".cache/browser/report", open: "never" }]],
  globalSetup: "./test/browser/global-setup.ts",
  use: {
    baseURL: WEB_ORIGIN,
    reducedMotion: "reduce",
    trace: "retain-on-failure",
  },
  // Two projects cover each width and each mode once: the phone's layout (the Menu sheet, the
  // folded page list, sideways scroll) does not change with the mode, and the tokens' contrast is
  // proven in both modes by test/brand-contrast.test.ts. So a desktop-only element is drawn here
  // in light only, and a phone-only one in dark only.
  projects: [
    { name: "desktop-light", use: { ...devices["Desktop Chrome"], colorScheme: "light" } },
    { name: "mobile-dark", use: { ...PHONE, colorScheme: "dark" } },
  ],
  webServer: {
    command: `pnpm exec next start --hostname 127.0.0.1 --port ${WEB_PORT}`,
    url: `${WEB_ORIGIN}/healthz`,
    // Never a server already on the port: its build's rewrites and env may not be the stub's.
    reuseExistingServer: false,
    timeout: 60_000,
    env: {
      API_INTERNAL_URL: API_ORIGIN,
      CHAT_INTERNAL_URL: CHAT_ORIGIN,
      LEGAL_CONTACT_EMAIL,
      NEXT_TELEMETRY_DISABLED: "1",
    },
  },
});
