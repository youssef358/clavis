import { describe, expect, it } from "vitest";
import { buildLlmsFullTxt, buildLlmsTxt } from "../src/generation/artifacts.js";
import type { Outline, PageRecord } from "../src/wiki/types.js";

const SHA = "3f786850e387550fdab836ed7e6dc881de23001b";

const OUTLINE: Outline = {
  pages: [
    {
      slug: "overview",
      title: "Overview",
      summary: "A tiny key-value store\n  for examples; read [Storage](./storage.md) first.",
      kind: "overview",
      candidateFiles: ["README.md"],
    },
    {
      slug: "architecture",
      title: "Architecture",
      summary: "How the modules fit, per [the design notes](https://kv.example/design).",
      kind: "architecture",
      candidateFiles: ["src/index.ts"],
    },
    {
      slug: "storage",
      title: "Storage [internals]",
      summary: "Where values live.",
      kind: "topic",
      candidateFiles: ["src/store.ts"],
    },
    {
      slug: "glossary",
      title: " \n ",
      summary: "",
      kind: "topic",
      candidateFiles: [],
    },
    {
      slug: "quoting",
      title: "The ` operator and C:\\",
      summary: "Uses `x` and `y`.",
      kind: "topic",
      candidateFiles: [],
    },
  ],
};

describe("buildLlmsTxt", () => {
  it("writes the llmstxt.org layout: title, summary, commit, then every page in outline order", () => {
    expect(buildLlmsTxt({ repoFullName: "acme/kv", commitSha: SHA, outline: OUTLINE })).toBe(
      [
        "# acme/kv",
        "",
        // A page link in a summary is reduced to its text; the entries are the page links.
        "> A tiny key-value store for examples; read Storage first.",
        "",
        "Wiki generated from commit `3f78685`. Each link below is one page of the wiki, as markdown.",
        "",
        "## Pages",
        "",
        "- [Overview](./overview.md): A tiny key-value store for examples; read Storage first.",
        "- [Architecture](./architecture.md): How the modules fit, per [the design notes](https://kv.example/design).",
        "- [Storage (internals)](./storage.md): Where values live.",
        // No title and no summary: the slug names the link, and there is no note.
        "- [glossary](./glossary.md)",
        // Escaped, a backtick cannot open a code span and a backslash cannot escape the bracket.
        "- [The \\` operator and C:\\\\](./quoting.md): Uses `x` and `y`.",
        "",
      ].join("\n"),
    );
  });

  it("leaves the blockquote out when the outline has no overview summary", () => {
    const outline: Outline = {
      pages: OUTLINE.pages.map((page) =>
        page.kind === "overview" ? { ...page, summary: " " } : page,
      ),
    };

    const llmsTxt = buildLlmsTxt({ repoFullName: "acme/kv", commitSha: SHA, outline });

    expect(llmsTxt.startsWith("# acme/kv\n\nWiki generated from commit `3f78685`.")).toBe(true);
    expect(llmsTxt).not.toContain(">");
  });

  it("normalises the commit SHA and refuses anything that is not one", () => {
    const upper = buildLlmsTxt({
      repoFullName: "acme/kv",
      commitSha: SHA.toUpperCase(),
      outline: OUTLINE,
    });
    expect(upper).toContain("commit `3f78685`");
    expect(() =>
      buildLlmsTxt({ repoFullName: "acme/kv", commitSha: "main", outline: OUTLINE }),
    ).toThrow(/full 40-character commit SHA/);
  });
});

describe("buildLlmsFullTxt", () => {
  const PAGES: PageRecord[] = [
    {
      slug: "storage",
      title: "Storage",
      markdown: "# Storage\n\nValues live in a `Map`.\n",
      citations: [
        { path: "src/store.ts", startLine: 1, endLine: 1 },
        { path: "src/odd`name.ts", startLine: 2, endLine: 9 },
      ],
      position: 3,
    },
    {
      slug: "overview",
      title: "Overview",
      markdown: "\n# Overview\n\nA tiny store. See [Storage](./storage).\n\n",
      citations: [],
      position: 0,
    },
    {
      slug: "cli",
      title: "CLI",
      // A line that reads as a marker, and a fence the page never closes.
      markdown: "# CLI\n\n<!-- page: storage -->\n\nRun it:\n\n````sh\nkv get answer\n",
      citations: [],
      position: 2,
    },
    {
      slug: "architecture",
      title: "Architecture",
      markdown: "# Architecture\n\n```mermaid\nflowchart TD\n  A[Caller] --> B[Store]\n```",
      citations: [{ path: "src/index.ts", startLine: 1, endLine: 3 }],
      position: 1,
    },
  ];

  it("concatenates the pages in position order, each with its marker and its sources", () => {
    expect(buildLlmsFullTxt({ repoFullName: "acme/kv", commitSha: SHA, pages: PAGES })).toBe(
      [
        "# acme/kv",
        "",
        "Wiki generated from commit `3f78685`. Every page follows in reading order; each starts with a `<!-- page: <slug> -->` line and ends with the sources it cites.",
        "",
        "<!-- page: overview -->",
        "",
        "# Overview",
        "",
        "A tiny store. See [Storage](./storage).",
        "",
        "<!-- page: architecture -->",
        "",
        "# Architecture",
        "",
        "```mermaid",
        "flowchart TD",
        "  A[Caller] --> B[Store]",
        "```",
        "",
        "Sources:",
        "",
        "- `src/index.ts:1-3`",
        "",
        "<!-- page: cli -->",
        "",
        "# CLI",
        "",
        // Only the file's own markers split it.
        "<!-- page : storage -->",
        "",
        "Run it:",
        "",
        "````sh",
        "kv get answer",
        // Closed with the page's own fence: left open, it would turn the next page into code.
        "````",
        "",
        "<!-- page: storage -->",
        "",
        "# Storage",
        "",
        "Values live in a `Map`.",
        "",
        "Sources:",
        "",
        "- `src/store.ts:1`",
        "- ``src/odd`name.ts:2-9``",
        "",
      ].join("\n"),
    );
  });

  it("closes a fence left open inside a list at the fence's own indentation", () => {
    // Closed at column 0 instead, the closing line would end the list and open a new fence.
    const page: PageRecord = {
      slug: "setup",
      title: "Setup",
      markdown: "# Setup\n\n- Install:\n\n  ~~~sh\n  pnpm add kv",
      citations: [],
      position: 0,
    };

    expect(buildLlmsFullTxt({ repoFullName: "acme/kv", commitSha: SHA, pages: [page] })).toContain(
      "<!-- page: setup -->\n\n# Setup\n\n- Install:\n\n  ~~~sh\n  pnpm add kv\n  ~~~\n",
    );
  });
});
