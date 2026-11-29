// @vitest-environment node
import { buildCustomRoute } from "next/dist/server/lib/router-utils/filesystem";
import { prepareDestination } from "next/dist/shared/lib/router/utils/prepare-destination";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import nextConfig from "../next.config";

async function afterFiles() {
  const rewrites = await nextConfig.rewrites?.();
  if (!rewrites || Array.isArray(rewrites) || !rewrites.afterFiles) {
    throw new Error("next.config.ts has no afterFiles rewrites");
  }
  return rewrites.afterFiles;
}

/**
 * Where `next start` proxies a path that none of the app's own routes serves: the first
 * afterFiles rewrite that matches, built as Next's router builds it (buildCustomRoute) and
 * filled as it fills it (prepareDestination). Null when none matches.
 */
async function proxiedTo(path: string): Promise<string | null> {
  for (const rule of await afterFiles()) {
    const route = buildCustomRoute("rewrite", rule);
    const params = route.match(path);
    if (params === false) continue;
    const { newUrl, destQuery, parsedDestination } = prepareDestination({
      appendParamsToQuery: true,
      destination: route.destination,
      params,
      query: {},
    });
    // Every matched name is used in the path, so none is appended as a query parameter.
    expect(destQuery).toEqual({});
    return `${parsedDestination.origin}${newUrl}`;
  }
  return null;
}

const API = "http://localhost:3001";
const CHAT = "http://localhost:3002";
const REPO = "/api/orgs/org_a/repos/4f1c2b9e-0d3a-4c55-9e1f-6a7b8c9d0e1f";
const SESSION = "0b7c6d2e-5f4a-4b3c-8d9e-1a2b3c4d5e6f";

describe("the /api rewrites", () => {
  beforeEach(() => {
    vi.stubEnv("API_INTERNAL_URL", "");
    vi.stubEnv("CHAT_INTERNAL_URL", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("send a repository's chat routes to the chat service", async () => {
    expect(await proxiedTo("/api/orgs/o/repos/r/chat/sessions")).toBe(
      `${CHAT}/api/orgs/o/repos/r/chat/sessions`,
    );
    expect(await proxiedTo(`${REPO}/chat/sessions/${SESSION}`)).toBe(
      `${CHAT}${REPO}/chat/sessions/${SESSION}`,
    );
    expect(await proxiedTo(`${REPO}/chat/sessions/${SESSION}/messages`)).toBe(
      `${CHAT}${REPO}/chat/sessions/${SESSION}/messages`,
    );
  });

  it("send every other /api path to api-service, the repository's wiki included", async () => {
    for (const path of [
      "/api/orgs/o/repos/r/wiki",
      `${REPO}/wiki/pages/overview`,
      `${REPO}/generation`,
      `${REPO}/chatty`,
      `${REPO}/chats/sessions`,
      "/api/orgs/org_a/chat/sessions",
      "/api/orgs/org_a/repos",
      "/api/auth/get-session",
      "/api/public/wiki/acme/widgets",
    ]) {
      expect(await proxiedTo(path), path).toBe(`${API}${path}`);
    }
  });

  it("follow CHAT_INTERNAL_URL for the chat routes only", async () => {
    vi.stubEnv("API_INTERNAL_URL", "http://api:3001");
    vi.stubEnv("CHAT_INTERNAL_URL", "http://chat:3002/");
    expect(await proxiedTo("/api/orgs/o/repos/r/chat/sessions")).toBe(
      "http://chat:3002/api/orgs/o/repos/r/chat/sessions",
    );
    expect(await proxiedTo("/api/orgs/o/repos/r/wiki")).toBe(
      "http://api:3001/api/orgs/o/repos/r/wiki",
    );
  });
});
