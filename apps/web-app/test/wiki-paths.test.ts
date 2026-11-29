// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  memberWikiPath,
  type WikiBase,
  wikiBasePath,
  wikiFilePath,
  wikiPagePath,
} from "@/lib/wiki/paths";

const PUBLIC: WikiBase = { kind: "public", owner: "acme", repo: "widgets" };
const ORG: WikiBase = {
  kind: "org",
  orgId: "org_7Qm2",
  repoId: "4f1c2b9e-0d3a-4c55-9e1f-6a7b8c9d0e1f",
  fullName: "acme/widgets",
};

describe("wiki paths", () => {
  it("serves a public wiki under /wiki/<owner>/<repo>", () => {
    expect(wikiBasePath(PUBLIC)).toBe("/wiki/acme/widgets");
    expect(wikiPagePath(PUBLIC, "request-routing")).toBe("/wiki/acme/widgets/request-routing");
    expect(wikiFilePath(PUBLIC, "llms.txt")).toBe("/wiki/acme/widgets/llms.txt");
  });

  it("serves an org wiki's pages under /repos/<owner>/<repo>/wiki, its raw files by the ids", () => {
    const base = "/repos/acme/widgets/wiki";
    const files = "/orgs/org_7Qm2/repos/4f1c2b9e-0d3a-4c55-9e1f-6a7b8c9d0e1f/wiki";
    expect(wikiBasePath(ORG)).toBe(base);
    expect(wikiPagePath(ORG, "overview")).toBe(`${base}/overview`);
    expect(wikiFilePath(ORG, "overview.md")).toBe(`${files}/overview.md`);
    expect(wikiFilePath(ORG, "llms-full.txt")).toBe(`${files}/llms-full.txt`);
  });

  it("gives a member's address of a wiki or a page by the repository's name, as the org base's", () => {
    expect(memberWikiPath("acme/widgets", null)).toBe("/repos/acme/widgets/wiki");
    expect(memberWikiPath("acme/widgets", "architecture")).toBe(
      "/repos/acme/widgets/wiki/architecture",
    );
    expect(memberWikiPath("acme/c?d#e", "a/b")).toBe("/repos/acme/c%3Fd%23e/wiki/a%2Fb");
    // The links of a member's wiki and the address a public wiki sends a member to are one.
    expect(memberWikiPath("acme/widgets", null)).toBe(wikiBasePath(ORG));
    expect(memberWikiPath("acme/widgets", "overview")).toBe(wikiPagePath(ORG, "overview"));
  });

  it("keeps the characters GitHub allows in names as they are", () => {
    expect(wikiBasePath({ kind: "public", owner: "Some-Org", repo: "my_repo.js" })).toBe(
      "/wiki/Some-Org/my_repo.js",
    );
  });

  it("percent-encodes each segment, so no value can add a segment, a query or a fragment", () => {
    expect(wikiBasePath({ kind: "public", owner: "a/b", repo: "c?d#e" })).toBe(
      "/wiki/a%2Fb/c%3Fd%23e",
    );
    expect(
      wikiBasePath({ kind: "org", orgId: "x/../y", repoId: "z", fullName: "acme/c?d#e" }),
    ).toBe("/repos/acme/c%3Fd%23e/wiki");
    expect(
      wikiFilePath({ kind: "org", orgId: "x/../y", repoId: "z", fullName: "a/b" }, "llms.txt"),
    ).toBe("/orgs/x%2F..%2Fy/repos/z/wiki/llms.txt");
    expect(wikiPagePath(PUBLIC, "a/b")).toBe("/wiki/acme/widgets/a%2Fb");
    expect(wikiFilePath(PUBLIC, "../x.md")).toBe("/wiki/acme/widgets/..%2Fx.md");
  });
});
