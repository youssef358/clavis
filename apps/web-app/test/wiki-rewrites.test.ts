// @vitest-environment node
import { buildCustomRoute } from "next/dist/server/lib/router-utils/filesystem";
import { prepareDestination } from "next/dist/shared/lib/router/utils/prepare-destination";
import { afterEach, describe, expect, it, vi } from "vitest";
import nextConfig, { WIKI_FILE } from "../next.config";

async function beforeFiles() {
  const rewrites = await nextConfig.rewrites?.();
  if (!rewrites || Array.isArray(rewrites) || !rewrites.beforeFiles) {
    throw new Error("next.config.ts has no beforeFiles rewrites");
  }
  return rewrites.beforeFiles;
}

/**
 * Where `next start` sends a browser path through the beforeFiles rewrites, or null when none
 * matches (the app's own routes then answer). Next's router builds each rule with
 * buildCustomRoute and fills the destination with prepareDestination; this calls the same two
 * functions, so a pattern that only looks right fails here.
 */
async function rewriteOf(path: string): Promise<string | null> {
  for (const rule of await beforeFiles()) {
    const route = buildCustomRoute("before_files_rewrite", rule);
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
const ORG = "/orgs/org_a/repos/4f1c2b9e-0d3a-4c55-9e1f-6a7b8c9d0e1f";
const ORG_API = `${API}/api/orgs/org_a/repos/4f1c2b9e-0d3a-4c55-9e1f-6a7b8c9d0e1f`;

describe("the wiki file rewrites", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("are the two raw-file rules, ahead of the app's routes", async () => {
    vi.stubEnv("API_INTERNAL_URL", "");
    expect(WIKI_FILE).toBe(":file(llms\\.txt|llms-full\\.txt|[^/]+\\.md)");
    expect(await beforeFiles()).toEqual([
      {
        source: `/wiki/:owner/:repo/${WIKI_FILE}`,
        destination: `${API}/api/public/wiki/:owner/:repo/files/:file`,
      },
      {
        source: `/orgs/:orgId/repos/:repoId/wiki/${WIKI_FILE}`,
        destination: `${API}/api/orgs/:orgId/repos/:repoId/wiki/files/:file`,
      },
    ]);
  });

  it("send a public wiki's llms.txt, llms-full.txt and page files to api-service", async () => {
    vi.stubEnv("API_INTERNAL_URL", "");
    expect(await rewriteOf("/wiki/acme/widgets/llms.txt")).toBe(
      `${API}/api/public/wiki/acme/widgets/files/llms.txt`,
    );
    expect(await rewriteOf("/wiki/acme/widgets/llms-full.txt")).toBe(
      `${API}/api/public/wiki/acme/widgets/files/llms-full.txt`,
    );
    expect(await rewriteOf("/wiki/acme/widgets/overview.md")).toBe(
      `${API}/api/public/wiki/acme/widgets/files/overview.md`,
    );
    expect(await rewriteOf("/wiki/Some-Org/my_repo.js/request-routing.md")).toBe(
      `${API}/api/public/wiki/Some-Org/my_repo.js/files/request-routing.md`,
    );
  });

  it("send an org wiki's files to the org route, where the cookie is checked", async () => {
    vi.stubEnv("API_INTERNAL_URL", "");
    expect(await rewriteOf(`${ORG}/wiki/llms.txt`)).toBe(`${ORG_API}/wiki/files/llms.txt`);
    expect(await rewriteOf(`${ORG}/wiki/llms-full.txt`)).toBe(
      `${ORG_API}/wiki/files/llms-full.txt`,
    );
    expect(await rewriteOf(`${ORG}/wiki/overview.md`)).toBe(`${ORG_API}/wiki/files/overview.md`);
  });

  it("leave pages, bases and other paths to the app", async () => {
    vi.stubEnv("API_INTERNAL_URL", "");
    for (const path of [
      "/wiki/acme/widgets",
      "/wiki/acme/widgets/",
      "/wiki/acme/widgets/overview",
      "/wiki/acme/widgets/overviewmd",
      "/wiki/acme/widgets/llmsXtxt",
      "/wiki/acme/widgets/llms.txt.bak",
      "/wiki/acme/widgets/.md",
      "/wiki/acme/widgets/docs/overview.md",
      "/wiki/acme/llms.txt",
      `${ORG}/wiki`,
      `${ORG}/wiki/overview`,
      `${ORG}/llms.txt`,
      "/orgs/org_a/llms.txt",
    ]) {
      expect(await rewriteOf(path), path).toBeNull();
    }
  });

  it("follow API_INTERNAL_URL", async () => {
    vi.stubEnv("API_INTERNAL_URL", "http://api:3001/");
    expect(await rewriteOf("/wiki/acme/widgets/llms.txt")).toBe(
      "http://api:3001/api/public/wiki/acme/widgets/files/llms.txt",
    );
    expect(await rewriteOf(`${ORG}/wiki/overview.md`)).toBe(
      `http://api:3001/api/orgs/org_a/repos/4f1c2b9e-0d3a-4c55-9e1f-6a7b8c9d0e1f/wiki/files/overview.md`,
    );
  });
});
