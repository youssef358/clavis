// @vitest-environment node
import { type WikiPageResponse, wikiPageResponse } from "@clavis/shared";
import { describe, expect, it } from "vitest";
import {
  canonicalWikiRoute,
  isPathSegment,
  resolvePublicWikiRoute,
  type WikiRoute,
  wikiPageMetadata,
  wikiPageSlug,
  wikiRoutePath,
} from "@/lib/wiki/route";

const REPO_ID = "4f1c2b9e-0d3a-4c55-9e1f-6a7b8c9d0e1f";

function publicRoute(owner: string, repo: string, slug: string | null): WikiRoute {
  return { base: { kind: "public", owner, repo }, slug };
}

describe("resolvePublicWikiRoute", () => {
  it("reads the base URL as the first page and one segment as a page slug", () => {
    expect(resolvePublicWikiRoute({ owner: "acme", repo: "widgets" })).toEqual(
      publicRoute("acme", "widgets", null),
    );
    expect(resolvePublicWikiRoute({ owner: "acme", repo: "widgets", slug: [] })).toEqual(
      publicRoute("acme", "widgets", null),
    );
    expect(
      resolvePublicWikiRoute({ owner: "Acme", repo: "my_repo.js", slug: ["request-routing"] }),
    ).toEqual(publicRoute("Acme", "my_repo.js", "request-routing"));
  });

  it("names no page for a second segment or a slug the pipeline never writes", () => {
    for (const slug of [
      ["overview", "extra"],
      ["Overview"],
      ["a_b"],
      ["a--b"],
      ["overview.md"],
      ["llms.txt"],
      [""],
      ["a".repeat(61)],
    ]) {
      const route = resolvePublicWikiRoute({ owner: "acme", repo: "widgets", slug });
      expect(route, slug.join("/")).toBeNull();
    }
    expect(
      resolvePublicWikiRoute({ owner: "acme", repo: "widgets", slug: ["a".repeat(60)] })?.slug,
    ).toBe("a".repeat(60));
  });

  it("refuses names a URL parser would collapse in api-service's path", () => {
    for (const [owner, repo] of [
      ["..", "widgets"],
      ["acme", "."],
      ["", "widgets"],
    ] as const) {
      expect(resolvePublicWikiRoute({ owner, repo }), `${owner}/${repo}`).toBeNull();
    }
  });
});

describe("wikiPageSlug and isPathSegment", () => {
  it("apply the same rules to a member's wiki address", () => {
    expect(wikiPageSlug(undefined)).toBeNull();
    expect(wikiPageSlug([])).toBeNull();
    expect(wikiPageSlug(["overview"])).toBe("overview");
    expect(wikiPageSlug(["a", "b"])).toBeUndefined();
    expect(wikiPageSlug(["A"])).toBeUndefined();
    expect(isPathSegment("widgets")).toBe(true);
    expect(isPathSegment("..")).toBe(false);
    expect(isPathSegment(".")).toBe(false);
    expect(isPathSegment("")).toBe(false);
  });
});

describe("wikiRoutePath", () => {
  it("is the base URL or the page's own URL", () => {
    expect(wikiRoutePath(publicRoute("acme", "widgets", null))).toBe("/wiki/acme/widgets");
    expect(wikiRoutePath(publicRoute("acme", "widgets", "overview"))).toBe(
      "/wiki/acme/widgets/overview",
    );
    expect(
      wikiRoutePath({
        base: { kind: "org", orgId: "org_a", repoId: REPO_ID, fullName: "acme/widgets" },
        slug: "overview",
      }),
    ).toBe("/repos/acme/widgets/wiki/overview");
  });
});

describe("canonicalWikiRoute", () => {
  it("is null when the URL already spells the repository's name", () => {
    expect(canonicalWikiRoute(publicRoute("acme", "widgets", null), "acme/widgets")).toBeNull();
    expect(canonicalWikiRoute(publicRoute("Acme", "Widgets", "x"), "Acme/Widgets")).toBeNull();
  });

  it("moves another case to the repository's own spelling, keeping the page", () => {
    expect(canonicalWikiRoute(publicRoute("acme", "widgets", null), "Acme/Widgets")).toEqual(
      publicRoute("Acme", "Widgets", null),
    );
    expect(
      canonicalWikiRoute(publicRoute("ACME", "widgets", "request-routing"), "acme/Widgets"),
    ).toEqual(publicRoute("acme", "Widgets", "request-routing"));
  });

  it("never moves an org route, nor follows a name that is not owner/repo", () => {
    const org: WikiRoute = {
      base: { kind: "org", orgId: "org_a", repoId: REPO_ID, fullName: "acme/widgets" },
      slug: null,
    };
    expect(canonicalWikiRoute(org, "Acme/Widgets")).toBeNull();
    expect(canonicalWikiRoute(publicRoute("acme", "widgets", null), "acme")).toBeNull();
    expect(canonicalWikiRoute(publicRoute("acme", "widgets", null), "acme/widgets/x")).toBeNull();
  });
});

describe("wikiPageMetadata", () => {
  function response(summary: string): WikiPageResponse {
    return wikiPageResponse.parse({
      wiki: {
        repo: { repoId: REPO_ID, fullName: "acme/widgets" },
        revision: {
          revisionId: "9b2f6a1e-3c4d-4e5f-8a9b-0c1d2e3f4a5b",
          commitSha: "3f786850e387550fdab836ed7e6dc881de23001b",
          publishedAt: "2026-11-08T10:15:00.000Z",
          scope: "public",
        },
        pages: [
          { slug: "overview", title: "Overview", summary: "", kind: "overview", position: 0 },
          { slug: "routing", title: "Routing", summary, kind: "topic", position: 1 },
        ],
      },
      page: {
        slug: "routing",
        title: "Routing",
        markdown: "# Routing\n",
        citations: [],
        position: 1,
      },
    });
  }

  it("titles a page '<title> · <owner>/<repo>' and describes it by its outline summary", () => {
    expect(wikiPageMetadata(response("How a request finds its handler."))).toEqual({
      title: "Routing · acme/widgets",
      description: "How a request finds its handler.",
    });
  });

  it("leaves the description to the site's when the outline has none", () => {
    expect(wikiPageMetadata(response(""))).toEqual({ title: "Routing · acme/widgets" });
  });
});
