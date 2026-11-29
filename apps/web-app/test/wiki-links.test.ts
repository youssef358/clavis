// @vitest-environment node
import { describe, expect, it } from "vitest";
import { resolveWikiLink } from "@/lib/wiki/links";
import type { WikiBase } from "@/lib/wiki/paths";

const PUBLIC: WikiBase = { kind: "public", owner: "acme", repo: "widgets" };
const ORG: WikiBase = { kind: "org", orgId: "org-1", repoId: "repo-1", fullName: "acme/widgets" };
const SLUGS: ReadonlySet<string> = new Set(["overview", "architecture", "request-routing"]);

describe("resolveWikiLink", () => {
  it.each([
    // Pages link to each other as ./<slug>, with an optional fragment.
    ["./architecture", "/wiki/acme/widgets/architecture"],
    ["./request-routing#retries", "/wiki/acme/widgets/request-routing#retries"],
    ["./overview#", "/wiki/acme/widgets/overview#"],
    // A fragment alone stays on the page (GFM footnotes link this way too).
    ["#retries", "#retries"],
    ["#user-content-fn-1", "#user-content-fn-1"],
  ])("links %j inside the wiki", (href, expected) => {
    expect(resolveWikiLink(href, PUBLIC, SLUGS)).toEqual({ kind: "internal", href: expected });
  });

  it("links a page of an org wiki under the repository's wiki in the Workspace", () => {
    expect(resolveWikiLink("./overview#setup", ORG, SLUGS)).toEqual({
      kind: "internal",
      href: "/repos/acme/widgets/wiki/overview#setup",
    });
  });

  it.each([
    ["https://example.com/docs?q=1#part", "https://example.com/docs?q=1#part"],
    ["http://example.com", "http://example.com/"],
    ["HTTPS://Example.COM/Path", "https://example.com/Path"],
  ])("links %j outside, as the URL parser reads it", (href, expected) => {
    expect(resolveWikiLink(href, PUBLIC, SLUGS)).toEqual({ kind: "external", href: expected });
  });

  it.each([
    // Schemes other than http(s), however they are spelled.
    "javascript:alert(1)",
    "JavaScript:alert(1)",
    "java\tscript:alert(1)",
    "data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==",
    "vbscript:msgbox(1)",
    "mailto:security@example.com",
    "tel:+15550100",
    "ftp://example.com/file",
    "file:///etc/passwd",
    // Not an absolute http(s) URL: protocol-relative, scheme without slashes, no host, spaces.
    "//evil.example/steal",
    "https:evil.example",
    "https://",
    "https://exa mple.com",
    " https://example.com",
    // Paths on this site, which the renderer never guesses at.
    "/admin",
    "../secrets",
    "./src/file.ts",
    "src/file.ts",
    "README.md",
    // Page-like links that do not name a page of this wiki exactly.
    "./unknown-page",
    "./Overview",
    "./overview/",
    "./overview.md",
    "./overview?tab=1",
    "./overview/../architecture",
    "overview",
    "./",
    "",
  ])("renders %j as text", (href) => {
    expect(resolveWikiLink(href, PUBLIC, SLUGS)).toEqual({ kind: "text" });
  });

  it("links only slugs of the pipeline's shape, even when the caller's set holds another", () => {
    const odd = new Set(["Bad_Slug", "a/b", "x.y"]);
    for (const slug of odd) {
      expect(resolveWikiLink(`./${slug}`, PUBLIC, odd), slug).toEqual({ kind: "text" });
    }
  });
});
