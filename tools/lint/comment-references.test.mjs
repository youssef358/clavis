import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { after, describe, it } from "node:test";
import { URL, fileURLToPath } from "node:url";
import { RuleTester } from "eslint";
import tseslint from "typescript-eslint";
import { commentSyntax, commentsOf, findReferences } from "./comment-references.mjs";
import plugin from "./eslint-plugin.mjs";

RuleTester.describe = describe;
RuleTester.it = it;
RuleTester.itOnly = it.only;

const ruleTester = new RuleTester({
  languageOptions: {
    parser: tseslint.parser,
    parserOptions: { ecmaFeatures: { jsx: true } },
  },
});

/** One reported reference, as RuleTester expects it. */
const reported = (what, match) => ({
  message: `This comment cites ${what} ("${match}"). Say what the code does and why in the comment's own words.`,
});

ruleTester.run("no-document-references", plugin.rules["no-document-references"], {
  valid: [
    "// Reads the query plan: an index scan, not a sequential one.\nconst a = 1;",
    "// We plan the outline before any page is written.\nconst a = 1;",
    "// Postgres refuses the row: it breaks a UNIQUE constraint on (id, org_id).\nconst a = 1;",
    "// The serving decision is made once, in getServingRevision.\nconst a = 1;",
    "/** Checked in a browser by test/browser/pages.spec.ts. */\nconst a = 1;",
    "/** The repository owner's name, as in `owner/repo`. */\nconst a = 1;",
    "// Links that look like repository files (`config.ts`, `docs/guide`, `README.md`).\nconst a = 1;",
    "// https://openrouter.ai/docs/api-reference/errors lists the codes.\nconst a = 1;",
    "// Date.parse rolls 2026-02-31 over to March, which Postgres refuses.\nconst a = 1;",
    "/** 2026-11-08T10:00:<second>.<micro>Z, with six fractional digits. */\nconst a = 1;",
    "// RFC 9110 §15.5.2: a 401 carries a WWW-Authenticate header.\nconst a = 1;",
    "// The Q&A routes answer with a stream.\nconst a = 1;",
    "// Format: `v1.<iv>.<tag>.<ciphertext>`.\nconst a = 1;",
    "const plan = { task: 1 }; // the plan's first task\n",
    // A reference in a string is not a comment.
    'const message = "ADR 0006: auth tables have no RLS";',
  ],
  invalid: [
    {
      code: "/** ADR 0005: the worker runs as a user that owns nothing but its cache. */\nconst a = 1;",
      errors: [reported("an architecture decision record", "ADR 0005")],
    },
    {
      code: "// Never logs a token (constraint 15).\nconst a = 1;",
      errors: [reported("a numbered constraint", "constraint 15")],
    },
    {
      // Split over two lines of a JSDoc comment.
      code: "/**\n * The revision it serves (constraint\n * 12), or null.\n */\nconst a = 1;",
      errors: [{ ...reported("a numbered constraint", "constraint 12"), line: 2 }],
    },
    {
      // Split over two line comments.
      code: "// The bell reads the list again this often (Plan\n// 5 decision 8).\nconst a = 1;",
      errors: [
        { ...reported("a plan or a task", "Plan 5"), line: 1 },
        { ...reported("a numbered decision", "decision 8"), line: 2 },
      ],
    },
    {
      code: "// fenced code, through Task 9's reader\nconst a = 1;",
      errors: [reported("a plan or a task", "Task 9")],
    },
    {
      code: "// toActivityFailure rethrows it unchanged (Amendment 2).\nconst a = 1;",
      errors: [reported("an amendment to a plan", "Amendment 2")],
    },
    {
      code: "/** The pre-publish checks (spec §4 step 7). */\nconst a = 1;",
      errors: [reported("a section of a design document", "§4")],
    },
    {
      code: "/* a known limitation, recorded in HANDOFF */\nconst a = 1;",
      errors: [reported("the hand-over notes", "HANDOFF")],
    },
    {
      code: "/** The three steps, in the vocabulary of CONTEXT.md. */\nconst a = 1;",
      errors: [reported("the glossary", "CONTEXT.md")],
    },
    {
      code: "/** The palette (docs/brand.md). */\nconst a = 1;",
      errors: [reported("a project document", "docs/brand.md")],
    },
    {
      code: "// See docs/adr/0006.\nconst a = 1;",
      errors: [reported("a project document", "docs/adr")],
    },
    {
      code: "// Exempt from the read gate (owner decision 2026-11-12).\nconst a = 1;",
      errors: [
        reported("an owner's decision", "owner decision"),
        reported("a date", "decision 2026-11-12"),
      ],
    },
    {
      code: "// A model in live QA (2026-10-15) wrote its page from memory.\nconst a = 1;",
      errors: [reported("a testing session", "QA"), reported("a date", "2026-10-15")],
    },
    {
      code: "// nothing it read (measured 2026-11-07: an empty answer)\nconst a = 1;",
      errors: [reported("a date", "measured 2026-11-07")],
    },
    {
      code: "// Fixed in PR #21.\nconst a = 1;",
      errors: [reported("a pull request", "PR #21")],
    },
    {
      code: "// The tree-sitter provider on the roadmap replaces only this.\nconst a = 1;",
      errors: [reported("the roadmap", "roadmap")],
    },
    {
      code: "const view = <div>{/* teal, as in docs/brand.md */}</div>;",
      errors: [reported("a project document", "docs/brand.md")],
    },
  ],
});

describe("comments of the files ESLint does not lint", () => {
  /** The references commentsOf and findReferences find, as their matched text. */
  const matches = (syntax, text) =>
    commentsOf(syntax, text).flatMap((pieces) => findReferences(pieces).map((r) => r.match));

  it("knows which files hold which comment syntax", () => {
    assert.equal(commentSyntax(".github/workflows/ci.yml"), "hash");
    assert.equal(commentSyntax("docker-compose.yml"), "hash");
    assert.equal(commentSyntax("apps/api-service/Dockerfile"), "hash");
    assert.equal(commentSyntax("apps/web-app/Dockerfile.dockerignore"), "hash");
    assert.equal(commentSyntax(".env.example"), "hash");
    assert.equal(commentSyntax(".husky/pre-commit"), "hash");
    assert.equal(commentSyntax("infra/postgres-init/01-init.sql"), "sql");
    assert.equal(commentSyntax("apps/web-app/app/globals.css"), "css");
    assert.equal(commentSyntax("apps/web-app/lib/env.ts"), null);
    assert.equal(commentSyntax("README.md"), null);
  });

  it("reads # comments, alone and after a value, and joins consecutive ones", () => {
    const yaml = [
      "# Constraint 54: the proxy streams.",
      "steps:",
      "  - run: pnpm lint # as in Plan",
      "    # 5 decision 12",
      '  - run: echo "#767676"',
    ].join("\n");
    assert.deepEqual(matches("hash", yaml), ["Constraint 54", "Plan 5", "decision 12"]);
  });

  it("leaves values alone: a # inside a word starts no comment", () => {
    assert.deepEqual(matches("hash", "COLOUR=ink#ADR 0005\nURL=https://x.test/#Plan 5\n"), []);
  });

  it("reads -- and /* */ comments in SQL", () => {
    const sql = [
      "-- Roles for the app (ADR 0006).",
      "CREATE ROLE app_user; --> statement-breakpoint",
      "/* As agreed in",
      "   decision 5 */",
      "SELECT 'a -- b';",
    ].join("\n");
    assert.deepEqual(matches("sql", sql), ["ADR 0006", "decision 5"]);
  });

  it("reads /* */ comments in CSS and nothing else", () => {
    const css = [
      "/*",
      " * The palette (docs/brand.md): near-white, ink.",
      " */",
      ":root { --accent: #8a1c1c; } /* Task 3 */",
      'a::after { content: "ADR 0005"; }',
    ].join("\n");
    assert.deepEqual(matches("css", css), ["docs/brand.md", "Task 3"]);
  });

  it("reports the line of each reference", () => {
    const [reference] = commentsOf("hash", "image: x\n\n# Per ADR 0005.\n").flatMap(findReferences);
    assert.equal("image: x\n\n# Per ADR 0005.\n".slice(0, reference.start).split("\n").length, 3);
  });
});

describe("check-comments.mjs", () => {
  const script = fileURLToPath(new URL("./check-comments.mjs", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "check-comments-"));
  after(() => rmSync(dir, { recursive: true, force: true }));

  /** Runs the script on the given files: its exit code and what it printed. */
  const run = (...files) => {
    try {
      execFileSync(process.execPath, [script, ...files], { encoding: "utf8", stdio: "pipe" });
      return { code: 0, stderr: "" };
    } catch (error) {
      return { code: error.status, stderr: error.stderr };
    }
  };

  it("passes a file whose comments cite nothing", () => {
    const file = join(dir, "clean.yml");
    writeFileSync(file, "# The proxy must stream answers.\nkey: value\n");
    assert.deepEqual(run(file), { code: 0, stderr: "" });
  });

  it("fails with the file, the line and the reference", () => {
    const file = join(dir, "Dockerfile");
    writeFileSync(file, "FROM node\n# git for clones (constraint 26).\nRUN true\n");
    const { code, stderr } = run(file);
    assert.equal(code, 1);
    assert.match(
      stderr,
      /Dockerfile:2: this comment cites a numbered constraint \("constraint 26"\)/,
    );
  });
});
