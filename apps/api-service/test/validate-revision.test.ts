import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ToolExecutionOptions, ToolSet } from "ai";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildLlmsTxt } from "../src/generation/artifacts.js";
import { sanitizeInternalLinks } from "../src/generation/links.js";
import { validateRevisionContent } from "../src/generation/validate.js";
import { createReadLedger, createRepoTools } from "../src/tools/repo-tools.js";
import type { Citation, OutlinePageKind, PageRecord } from "../src/wiki/types.js";

const SHA = "3f786850e387550fdab836ed7e6dc881de23001b";

let base: string;
let root: string;

/** Writes a file into the checkout, creating its directories. */
function write(path: string, content: string): void {
  const absolute = join(root, path);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
}

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "clavis-validate-"));
  root = join(base, "checkout");
  write("README.md", "# kv\n\nA tiny store.\n"); // 3 lines: the final newline ends line 3
  write(
    "src/index.ts",
    'import { store } from "./store.js";\n\nexport const answer = store.get("answer");',
  ); // 3 lines, no final newline
  write("src/store.ts", 'export const store = new Map();\r\nstore.set("answer", 42);\r\n'); // 2 CRLF lines
  write("src/empty.ts", "");
  write(".git/config", "[core]\n\tsymlinks = false\n");
  write("dist/max.txt", `${"x".repeat(1023)}\n`.repeat(1024)); // exactly read_file's 1 MiB ceiling
  write("dist/bundle.js", "x".repeat(1024 * 1024 + 1)); // one byte over it
  // Where another tenant's checkout would sit, and a link to it. Checkouts set
  // core.symlinks=false, so a clone never holds a link; this pins the second wall. A junction
  // needs no privilege on Windows; elsewhere Node makes an ordinary symlink.
  writeFileSync(join(base, "outside.txt"), "another tenant's code\n");
  mkdirSync(join(base, "other-tenant"));
  writeFileSync(join(base, "other-tenant", "secret.txt"), "another tenant's code\n");
  symlinkSync(join(base, "other-tenant"), join(root, "linked"), "junction");
  // A link to the checkout itself, as a linked cache directory would be.
  symlinkSync(root, join(base, "checkout-link"), "junction");
});

afterAll(() => {
  // Remove the links themselves first, so the recursive delete never walks through them.
  unlinkSync(join(root, "linked"));
  unlinkSync(join(base, "checkout-link"));
  rmSync(base, { recursive: true, force: true });
});

function page(slug: string, markdown: string, citations: Citation[] = []): PageRecord {
  return { slug, title: slug, markdown, citations, position: 0 };
}

function kindOf(slug: string): OutlinePageKind {
  return slug === "overview" || slug === "architecture" ? slug : "topic";
}

/** The llms.txt the pipeline would assemble for exactly these pages. */
function llmsTxtFor(pages: PageRecord[]): string {
  return buildLlmsTxt({
    repoFullName: "acme/kv",
    commitSha: SHA,
    outline: {
      pages: pages.map((p) => ({
        slug: p.slug,
        title: p.title,
        summary: `About ${p.slug}.`,
        kind: kindOf(p.slug),
        candidateFiles: [],
      })),
    },
  });
}

const callOptions: ToolExecutionOptions<unknown> = {
  toolCallId: "call-1",
  messages: [],
  context: undefined,
};

/** Runs one of the repository tools the way the AI SDK does and returns its text. */
async function call(tools: ToolSet, name: string, input: Record<string, unknown>) {
  const execute = tools[name]?.execute;
  if (!execute) throw new Error(`no executable tool named ${name}`);
  const output: unknown = await execute(input, callOptions);
  if (typeof output !== "string") throw new Error(`${name} returned ${typeof output}, not text`);
  return output;
}

describe("validateRevisionContent", () => {
  it("passes a revision whose citations, links and llms.txt all resolve", async () => {
    const pages = [
      page("overview", "# Overview\n\nA tiny store; start with [Architecture](./architecture).\n", [
        { path: "README.md", startLine: 1, endLine: 3 },
      ]),
      page(
        "architecture",
        [
          "# Architecture",
          "",
          "Callers read [the store](./storage#api) through `src/index.ts`.",
          "",
          "![data flow](./flow) and [the source](./src/index.ts) are not wiki pages.",
          "",
          "```markdown",
          "[an example link](./not-a-page)",
          "```",
          "",
          "- A fence nested in a list is code too:",
          "",
          "      ~~~md",
          "      [another example](./nor-this-one)",
          "      ~~~",
          "",
          "Inline code is not a link either: `[x](./nowhere)`.",
        ].join("\n"),
        [
          { path: "src/index.ts", startLine: 3, endLine: 3 }, // the last line has no newline
          { path: "src/store.ts", startLine: 1, endLine: 2 }, // CRLF counts as one break
        ],
      ),
      page("storage", "# Storage\n\n## API\n\nValues live in a `Map`.\n", [
        { path: "src/store.ts", startLine: 2, endLine: 2 },
      ]),
    ];

    await expect(
      validateRevisionContent({ root, pages, llmsTxt: llmsTxtFor(pages) }),
    ).resolves.toEqual({ ok: true });
  });

  it("accepts every Citation read_file records, and refuses the file read_file refuses", async () => {
    const ledger = createReadLedger();
    const tools = createRepoTools(root, { ledger });
    await call(tools, "read_file", { path: "README.md" });
    await call(tools, "read_file", { path: "src/index.ts", startLine: 3 });
    await call(tools, "read_file", { path: "src/store.ts" });
    await call(tools, "read_file", { path: "dist/max.txt", startLine: 1020 });
    expect(await call(tools, "read_file", { path: "dist/bundle.js" })).toMatch(/too large/);
    const read = ledger.citations();
    expect(read).toEqual([
      { path: "README.md", startLine: 1, endLine: 3 },
      { path: "dist/max.txt", startLine: 1020, endLine: 1024 },
      { path: "src/index.ts", startLine: 3, endLine: 3 },
      { path: "src/store.ts", startLine: 1, endLine: 2 },
    ]);
    const pages = [
      page("overview", "# Overview\n\nText.\n", read),
      page("architecture", "# Architecture\n\nText.\n", [
        { path: "dist/bundle.js", startLine: 1, endLine: 1 },
      ]),
    ];

    expect(await validateRevisionContent({ root, pages, llmsTxt: llmsTxtFor(pages) })).toEqual({
      ok: false,
      problems: [
        'page "architecture" cites dist/bundle.js, which is larger than read_file reads (1048577 bytes)',
      ],
    });
  });

  // Markdown that sanitizeInternalLinks leaves alone. A link check that read markdown its own way
  // would fail these revisions, non-retryably, over links the pipeline itself accepted.
  it.each([
    ["an escaped bracket", "See \\[Old](./old-page) here."],
    ["a code span across lines", "The `config\n[x](./gone)` value."],
    ["a stray backtick", "Quote the ` character.\n\nSee [Old](./old-page).\n\nThen `x` is code."],
    ["a link inside link text", "[see [x](./gone) here](./storage)"],
    ["link text across a blank line", "[old\n\npage](./old-page)"],
    ["a backtick in a fence's info string", "```js `x`\n```\n[y](./gone)\n```"],
  ])("accepts a page the sanitiser leaves as it is: %s", async (_name, text) => {
    const slugs = new Set(["overview", "architecture", "storage"]);
    const pages = [
      page("overview", sanitizeInternalLinks(`# Overview\n\n${text}\n`, slugs)),
      page("architecture", "# Architecture\n\nText.\n"),
      page("storage", "# Storage\n\nText.\n"),
    ];

    expect(await validateRevisionContent({ root, pages, llmsTxt: llmsTxtFor(pages) })).toEqual({
      ok: true,
    });
  });

  it("fails a page link the sanitiser would still change, naming its line", async () => {
    const pages = [
      // Never sanitised: a page this revision does not have.
      page("overview", "# Overview\n\nText.\n\nSee [Old](./old-page).\n"),
      // A page this revision has, but not written ./<slug>.
      page("architecture", "# Architecture\n\nSee [the overview](overview).\n"),
    ];

    expect(await validateRevisionContent({ root, pages, llmsTxt: llmsTxtFor(pages) })).toEqual({
      ok: false,
      problems: [
        'page "overview" links to a page that is not in this revision, or not as ./<slug> (line 5)',
        'page "architecture" links to a page that is not in this revision, or not as ./<slug> (line 3)',
      ],
    });
  });

  it("reports every problem of the revision at once", async () => {
    const pages = [
      page("overview", "# Overview\n\nSee [Storage](./storage) and [Old](./old-page).\n", [
        { path: "README.md", startLine: 1, endLine: 4 },
        { path: "src/store.ts", startLine: 1, endLine: 3 },
        { path: "src/missing.ts", startLine: 1, endLine: 1 },
        { path: "../outside.txt", startLine: 1, endLine: 1 },
        { path: "/etc/passwd", startLine: 1, endLine: 1 },
        { path: ".git/config", startLine: 1, endLine: 1 },
        { path: "./README.md", startLine: 1, endLine: 1 },
        { path: "src\\store.ts", startLine: 1, endLine: 1 },
        { path: "src/store.ts\0", startLine: 1, endLine: 1 },
      ]),
      page("storage", "# Storage\n\n## Details\n\n", [
        { path: "src", startLine: 1, endLine: 1 },
        { path: "linked", startLine: 1, endLine: 1 },
        { path: "linked/secret.txt", startLine: 1, endLine: 1 },
        { path: "dist/bundle.js", startLine: 1, endLine: 1 },
        { path: "src/index.ts", startLine: 0, endLine: 1 },
        { path: "src/index.ts", startLine: 2, endLine: 1 },
        { path: "src/empty.ts", startLine: 1, endLine: 1 },
      ]),
    ];
    const llmsTxt = [
      "# acme/kv",
      "",
      "## Pages",
      "",
      "- [Overview](./overview.md): About overview.",
      "- [Gone](./gone.md): A page that was dropped.",
      "",
    ].join("\n");

    expect(await validateRevisionContent({ root, pages, llmsTxt })).toEqual({
      ok: false,
      problems: [
        "the architecture page is missing",
        'page "overview" cites README.md:1-4, but the file has 3 lines',
        'page "overview" cites src/store.ts:1-3, but the file has 2 lines',
        'page "overview" cites src/missing.ts, which does not exist at this commit',
        'page "overview" cites "../outside.txt", which is not a repository file path',
        'page "overview" cites "/etc/passwd", which is not a repository file path',
        'page "overview" cites ".git/config", which is not a repository file path',
        'page "overview" cites "./README.md", which is not a repository file path',
        // A bad path is shown JSON-quoted, so a backslash or a NUL is visible.
        'page "overview" cites "src\\\\store.ts", which is not a repository file path',
        'page "overview" cites "src/store.ts\\u0000", which is not a repository file path',
        'page "overview" links to a page that is not in this revision, or not as ./<slug> (line 3)',
        'page "storage" has nothing but its heading',
        'page "storage" cites src, which is not a regular file',
        // A link is not a regular file, and nothing is cited through one.
        'page "storage" cites linked, which is not a regular file',
        'page "storage" cites linked/secret.txt, which is reached through a link out of the checkout',
        'page "storage" cites dist/bundle.js, which is larger than read_file reads (1048577 bytes)',
        'page "storage" cites src/index.ts with the invalid line range 0-1',
        'page "storage" cites src/index.ts with the invalid line range 2-1',
        'page "storage" cites src/empty.ts:1-1, but the file has 0 lines',
        "llms.txt links to ./gone.md, which is not a page of this revision",
        'llms.txt does not list the page "storage"',
      ],
    });
  });

  it("compares real paths on both sides, so a checkout reached through a link validates", async () => {
    // Through checkout-link, no cited file's real path starts with the root as given. Compared
    // with that root, README.md would read as outside too; compared with the root's real path,
    // only the file reached through linked/ is.
    const pages = [
      page("overview", "# Overview\n\nText.\n", [{ path: "README.md", startLine: 1, endLine: 3 }]),
      page("architecture", "# Architecture\n\nText.\n", [
        { path: "linked/secret.txt", startLine: 1, endLine: 1 },
      ]),
    ];
    const linkedRoot = join(base, "checkout-link");

    expect(
      await validateRevisionContent({ root: linkedRoot, pages, llmsTxt: llmsTxtFor(pages) }),
    ).toEqual({
      ok: false,
      problems: [
        'page "architecture" cites linked/secret.txt, which is reached through a link out of the checkout',
      ],
    });
  });

  it("requires the overview page as well", async () => {
    const pages = [page("architecture", "# Architecture\n\nText.\n")];

    expect(await validateRevisionContent({ root, pages, llmsTxt: llmsTxtFor(pages) })).toEqual({
      ok: false,
      problems: ["the overview page is missing"],
    });
  });

  it("caps what it reports at 50 problems and cuts long paths", async () => {
    const long = `src/${"deep/".repeat(60)}gone.ts`;
    const missing = Array.from({ length: 59 }, (_, i) => ({
      path: `src/missing-${i}.ts`,
      startLine: 1,
      endLine: 1,
    }));
    const pages = [
      page("overview", "# Overview\n\nText.\n", [
        { path: long, startLine: 1, endLine: 1 },
        ...missing,
      ]),
      page("architecture", "# Architecture\n\nText.\n"),
    ];

    const result = await validateRevisionContent({ root, pages, llmsTxt: llmsTxtFor(pages) });

    expect(result.ok).toBe(false);
    const problems = result.ok ? [] : result.problems;
    expect(problems).toHaveLength(51);
    expect(problems[0]).toBe(
      `page "overview" cites ${long.slice(0, 200)}…, which does not exist at this commit`,
    );
    expect(problems[49]).toBe(
      'page "overview" cites src/missing-48.ts, which does not exist at this commit',
    );
    expect(problems[50]).toBe("more problems not shown: 10");
  });

  it("checks a page of adversarial backtick runs in well under a second", async () => {
    // Backtick runs of every length from 1 to 200 (20 KB on one line): a backtracking code-span
    // regex takes over a minute on this; the shared worker's event loop would stall with it.
    const runs = Array.from({ length: 200 }, (_, i) => "`".repeat(i + 1)).join(" ");
    const pages = [
      page("overview", `# Overview\n\nDelimiters: ${runs}\n`),
      page("architecture", "# Architecture\n\nText.\n"),
    ];

    const started = performance.now();
    const result = await validateRevisionContent({ root, pages, llmsTxt: llmsTxtFor(pages) });

    expect(result).toEqual({ ok: true });
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("throws when the checkout itself is missing, so the activity retries instead of failing", async () => {
    const pages = [
      page("overview", "# Overview\n\nText.\n", [{ path: "README.md", startLine: 1, endLine: 1 }]),
      page("architecture", "# A\n\nText.\n"),
    ];
    const llmsTxt = llmsTxtFor(pages);

    await expect(
      validateRevisionContent({ root: join(base, "evicted"), pages, llmsTxt }),
    ).rejects.toThrow(/ENOENT/);
    // Not "README.md does not exist" for every Citation: the checkout is what is wrong.
    await expect(
      validateRevisionContent({ root: join(root, "README.md"), pages, llmsTxt }),
    ).rejects.toThrow(/is not a directory/);
  });
});
