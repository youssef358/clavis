// @vitest-environment node
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import nextConfig, { API_PROXY_TIMEOUT_MS, REPO_ROOT, SHARED_SOURCE } from "../next.config";

async function rewrites() {
  if (!nextConfig.rewrites) throw new Error("next.config.ts defines no rewrites");
  return nextConfig.rewrites();
}

async function afterFiles() {
  const all = await rewrites();
  if (Array.isArray(all) || !all.afterFiles) throw new Error("next.config.ts has no afterFiles");
  return all.afterFiles;
}

const CHAT_RULE = "/api/orgs/:orgId/repos/:repoId/chat/:path*";

describe("next.config.ts", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("sends the chat routes to the chat service, every other /api/* to api-service", async () => {
    vi.stubEnv("API_INTERNAL_URL", "");
    vi.stubEnv("CHAT_INTERNAL_URL", "");
    // beforeFiles holds the wiki file rewrites (wiki-rewrites.test.ts); where each path
    // lands is in api-rewrites.test.ts.
    expect(await afterFiles()).toEqual([
      {
        source: CHAT_RULE,
        destination: "http://localhost:3002/api/orgs/:orgId/repos/:repoId/chat/:path*",
      },
      { source: "/api/:path*", destination: "http://localhost:3001/api/:path*" },
    ]);
  });

  it("follows API_INTERNAL_URL, without doubling a trailing slash", async () => {
    vi.stubEnv("API_INTERNAL_URL", "http://api:3001/");
    vi.stubEnv("CHAT_INTERNAL_URL", "");
    expect((await afterFiles())[1]).toEqual({
      source: "/api/:path*",
      destination: "http://api:3001/api/:path*",
    });
  });

  it("follows CHAT_INTERNAL_URL, without doubling a trailing slash", async () => {
    vi.stubEnv("API_INTERNAL_URL", "");
    vi.stubEnv("CHAT_INTERNAL_URL", "http://chat:3002/");
    expect((await afterFiles())[0]).toEqual({
      source: CHAT_RULE,
      destination: "http://chat:3002/api/orgs/:orgId/repos/:repoId/chat/:path*",
    });
  });

  it("refuses to build with an API_INTERNAL_URL that is not an http(s) URL", async () => {
    vi.stubEnv("API_INTERNAL_URL", "api:3001");
    vi.stubEnv("CHAT_INTERNAL_URL", "");
    await expect(rewrites()).rejects.toThrow(/API_INTERNAL_URL/);
  });

  it("refuses to build with a CHAT_INTERNAL_URL that is not an http(s) URL", async () => {
    vi.stubEnv("API_INTERNAL_URL", "");
    vi.stubEnv("CHAT_INTERNAL_URL", "chat:3002");
    await expect(rewrites()).rejects.toThrow(/CHAT_INTERNAL_URL/);
  });

  it("transpiles @clavis/shared, which ships TypeScript source", () => {
    expect(nextConfig.transpilePackages).toContain("@clavis/shared");
  });

  it("runs the specifier loader on packages/shared/src and nothing else", () => {
    expect(nextConfig.turbopack?.rules?.["*.ts"]).toEqual({
      condition: { path: SHARED_SOURCE },
      loaders: [expect.stringMatching(/nodenext-specifiers-loader\.cjs$/)],
    });
    for (const path of [
      "packages/shared/src/index.ts",
      "C:\\repo\\packages\\shared\\src\\api.ts",
      "/repo/packages/shared/src/wiki.ts",
    ]) {
      expect(SHARED_SOURCE.test(path), path).toBe(true);
    }
    for (const path of [
      "apps/web-app/lib/env.ts",
      "packages/shared/test/wiki.test.ts",
      "node_modules/.pnpm/zod@4.5.4/node_modules/zod/src/index.ts",
    ]) {
      expect(SHARED_SOURCE.test(path), path).toBe(false);
    }
  });

  it("waits for api-service longer than its slowest request", () => {
    // Saving an LLM Configuration runs two provider calls of up to 20 s each
    // (LLM_CHECK_TIMEOUT_MS); Next's own default, 30 s, would cut it to a 500.
    expect(API_PROXY_TIMEOUT_MS).toBeGreaterThan(2 * 20_000);
    expect(nextConfig.experimental?.proxyTimeout).toBe(API_PROXY_TIMEOUT_MS);
  });

  it("builds a standalone server traced from the repository root", () => {
    // The web image runs .next/standalone/apps/web-app/server.js. Traced from
    // apps/web-app alone, it would miss @clavis/shared and pnpm's store, both above it.
    expect(nextConfig.output).toBe("standalone");
    expect(nextConfig.outputFileTracingRoot).toBe(REPO_ROOT);
    expect(existsSync(join(REPO_ROOT, "pnpm-workspace.yaml"))).toBe(true);
    expect(existsSync(join(REPO_ROOT, "apps", "web-app", "next.config.ts"))).toBe(true);
  });
});
