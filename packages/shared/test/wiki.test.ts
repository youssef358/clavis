import { describe, expect, it } from "vitest";
import {
  WIKI_SLUG,
  WIKI_SLUG_MAX_LENGTH,
  citation,
  citationUrl,
  isWikiSlug,
  parseWikiFileName,
  type Citation,
} from "../src/index.js";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const BLOB = `https://github.com/acme/widgets/blob/${SHA}`;

/** A citation of lines 3–9 of `path`. */
function at(path: string): Citation {
  return { path, startLine: 3, endLine: 9 };
}

describe("WIKI_SLUG", () => {
  it("is the pipeline's slug shape: lowercase words joined by single dashes", () => {
    for (const slug of ["overview", "architecture", "request-routing", "v2-api", "a1"]) {
      expect(WIKI_SLUG.test(slug)).toBe(true);
    }
    for (const slug of ["", "Overview", "a--b", "-a", "a-", "a_b", "a.b", "a/b", "é"]) {
      expect(WIKI_SLUG.test(slug)).toBe(false);
    }
    expect(WIKI_SLUG_MAX_LENGTH).toBe(60);
  });
});

describe("citation", () => {
  it("accepts a stored citation, a single line included", () => {
    expect(citation.parse(at("src/index.ts"))).toEqual(at("src/index.ts"));
    expect(citation.safeParse({ path: "a.ts", startLine: 4, endLine: 4 }).success).toBe(true);
  });

  it("rejects an empty path, a line below 1, a fractional line and a reversed range", () => {
    expect(citation.safeParse(at("")).success).toBe(false);
    expect(citation.safeParse({ ...at("a.ts"), startLine: 0 }).success).toBe(false);
    expect(citation.safeParse({ ...at("a.ts"), endLine: 9.5 }).success).toBe(false);
    expect(citation.safeParse({ path: "a.ts", startLine: 9, endLine: 3 }).success).toBe(false);
  });

  it("rejects an extra key", () => {
    expect(citation.safeParse({ ...at("a.ts"), sha: SHA }).success).toBe(false);
  });
});

describe("citationUrl", () => {
  it("links a plain path to its line range at the commit", () => {
    expect(citationUrl("acme/widgets", SHA, at("src/index.ts"))).toBe(`${BLOB}/src/index.ts#L3-L9`);
  });

  it("keeps nested directories and dot-files, and links a single line as a range", () => {
    expect(citationUrl("acme/widgets", SHA, at("packages/core/src/lib/a.ts"))).toBe(
      `${BLOB}/packages/core/src/lib/a.ts#L3-L9`,
    );
    expect(citationUrl("acme/widgets", SHA, at(".github/workflows/ci.yml"))).toBe(
      `${BLOB}/.github/workflows/ci.yml#L3-L9`,
    );
    expect(citationUrl("acme/widgets", SHA, { path: "a.ts", startLine: 5, endLine: 5 })).toBe(
      `${BLOB}/a.ts#L5-L5`,
    );
  });

  it("percent-encodes every path segment, so no character can end the path early", () => {
    expect(citationUrl("acme/widgets", SHA, at("docs/My Notes.md"))).toBe(
      `${BLOB}/docs/My%20Notes.md#L3-L9`,
    );
    expect(citationUrl("acme/widgets", SHA, at("src/a#b.ts"))).toBe(`${BLOB}/src/a%23b.ts#L3-L9`);
    expect(citationUrl("acme/widgets", SHA, at("src/what?.ts"))).toBe(
      `${BLOB}/src/what%3F.ts#L3-L9`,
    );
    expect(citationUrl("acme/widgets", SHA, at("src/100%.ts"))).toBe(`${BLOB}/src/100%25.ts#L3-L9`);
    expect(citationUrl("acme/widgets", SHA, at("docs/café/naïve.md"))).toBe(
      `${BLOB}/docs/caf%C3%A9/na%C3%AFve.md#L3-L9`,
    );
  });

  it("percent-encodes both segments of the repository name", () => {
    expect(citationUrl("acme/wid#gets", SHA, at("a.ts"))).toBe(
      `https://github.com/acme/wid%23gets/blob/${SHA}/a.ts#L3-L9`,
    );
    expect(citationUrl("acme/widgets.js", SHA, at("a.ts"))).toBe(
      `https://github.com/acme/widgets.js/blob/${SHA}/a.ts#L3-L9`,
    );
  });

  it("refuses a path that is not a plain repo-relative POSIX path", () => {
    for (const path of [
      "",
      ".",
      "..",
      "../etc/passwd",
      "src/../../x.ts",
      "./src/x.ts",
      "src/./x.ts",
      "src//x.ts",
      "src/x.ts/",
      "/src/x.ts",
      "src\\x.ts",
      "C:\\src\\x.ts",
    ]) {
      expect(citationUrl("acme/widgets", SHA, at(path)), path).toBeNull();
    }
  });

  it("refuses a path that cannot be encoded instead of throwing", () => {
    // encodeURIComponent throws a URIError on a lone surrogate.
    expect(citationUrl("acme/widgets", SHA, at(`src/${String.fromCharCode(0xd800)}.ts`))).toBe(
      null,
    );
  });

  it("refuses an invalid line range", () => {
    const range = (startLine: number, endLine: number) =>
      citationUrl("acme/widgets", SHA, { path: "a.ts", startLine, endLine });
    expect(range(9, 3)).toBeNull();
    expect(range(0, 3)).toBeNull();
    expect(range(-1, 3)).toBeNull();
    expect(range(1.5, 3)).toBeNull();
    expect(range(1, Number.NaN)).toBeNull();
    expect(range(1, Number.POSITIVE_INFINITY)).toBeNull();
  });

  it("refuses a repository name that is not exactly owner/repo", () => {
    for (const fullName of [
      "",
      "acme",
      "acme/",
      "/widgets",
      "acme/widgets/extra",
      "acme//widgets",
      "acme/..",
      "./widgets",
      "acme\\x/widgets",
    ]) {
      expect(citationUrl(fullName, SHA, at("a.ts")), fullName).toBeNull();
    }
  });

  it("refuses a commit that is not one plain segment, which would change the link's path", () => {
    for (const commit of ["", ".", "..", `${SHA}/..`, `main/${SHA}`]) {
      expect(citationUrl("acme/widgets", commit, at("a.ts")), commit).toBeNull();
    }
  });
});

describe("isWikiSlug", () => {
  it("accepts what the pipeline writes, up to 60 characters, and nothing else", () => {
    for (const slug of ["overview", "request-routing", "v2", "a".repeat(WIKI_SLUG_MAX_LENGTH)]) {
      expect(isWikiSlug(slug), slug).toBe(true);
    }
    for (const slug of ["", "Overview", "-x", "x-", "a--b", "../x", "a".repeat(61)]) {
      expect(isWikiSlug(slug), slug).toBe(false);
    }
  });
});

describe("parseWikiFileName", () => {
  it("names the two artifacts", () => {
    expect(parseWikiFileName("llms.txt")).toEqual({ kind: "artifact", artifact: "llms_txt" });
    expect(parseWikiFileName("llms-full.txt")).toEqual({
      kind: "artifact",
      artifact: "llms_full_txt",
    });
  });

  it("names a page by its slug", () => {
    expect(parseWikiFileName("overview.md")).toEqual({ kind: "page", slug: "overview" });
    expect(parseWikiFileName("request-routing.md")).toEqual({
      kind: "page",
      slug: "request-routing",
    });
    const longest = "a".repeat(WIKI_SLUG_MAX_LENGTH);
    expect(parseWikiFileName(`${longest}.md`)).toEqual({ kind: "page", slug: longest });
  });

  it("reads llms.md and llms-full.md as pages: both are valid slugs, not artifacts", () => {
    expect(parseWikiFileName("llms.md")).toEqual({ kind: "page", slug: "llms" });
    expect(parseWikiFileName("llms-full.md")).toEqual({ kind: "page", slug: "llms-full" });
  });

  it("refuses every other name", () => {
    for (const name of [
      "",
      ".md",
      "Overview.md",
      "overview.MD",
      "overview",
      "overview.md.md",
      "a/b.md",
      "a%2Fb.md",
      "../overview.md",
      "-a.md",
      "a--b.md",
      `${"a".repeat(WIKI_SLUG_MAX_LENGTH + 1)}.md`,
      "x.txt",
      "LLMS.TXT",
      "llms.txt.md",
      "llms_full.txt",
    ]) {
      expect(parseWikiFileName(name), name).toBeNull();
    }
  });
});
