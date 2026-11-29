import { testDatabase, testRepoCacheDir } from "./helpers/test-db-name.js";

// Tests must not depend on a real .env. Every value here is a throwaway
// default; parseApiConfig and parseWorkerConfig stay fail-loud in production
// because nothing populates these outside the test runner.

// This worktree's own test database (test/helpers/test-db-name.ts): the URLs
// already in the environment win, as CI sets them, else the database named
// after the checkout's branch, which test/global-setup.ts created and migrated.
const database = testDatabase();

const defaults: Record<string, string> = {
  DATABASE_URL: database.appUrl,
  DATABASE_URL_TEST: database.appUrl,
  DATABASE_URL_TEST_MIGRATIONS: database.ownerUrl,
  TEMPORAL_ADDRESS: "localhost:7233",
  PORT: "3001",
  BETTER_AUTH_SECRET: "test-secret-at-least-32-characters-long",
  BETTER_AUTH_URL: "http://localhost:3000",
  GITHUB_CLIENT_ID: "test-client-id",
  GITHUB_CLIENT_SECRET: "test-client-secret",
  GITHUB_APP_ID: "000000",
  GITHUB_APP_SLUG: "clavis-test",
  // A syntactically valid PEM header is all the config checks; no test signs a JWT.
  GITHUB_APP_PRIVATE_KEY_BASE64: Buffer.from(
    "-----BEGIN RSA PRIVATE KEY-----\ntest\n-----END RSA PRIVATE KEY-----\n",
  ).toString("base64"),
  // The worker's keys. No test reaches OpenRouter: models are mocks, and the
  // real adapter runs against a stand-in fetch.
  PLATFORM_LLM_API_KEY: "test-platform-llm-api-key",
  // 32 throwaway bytes, base64-encoded as `openssl rand -base64 32` prints them.
  MASTER_KEY: Buffer.alloc(32, 1).toString("base64"),
  // Never the developer's real cache (<repo root>/.cache/repos, which a local worker
  // fills), and never another worktree's test cache: a test that builds a cache
  // from parseWorkerConfig(process.env) without overriding rootDir lands here.
  REPO_CACHE_DIR: testRepoCacheDir(database.name),
};

for (const [key, value] of Object.entries(defaults)) {
  process.env[key] ??= value;
}
