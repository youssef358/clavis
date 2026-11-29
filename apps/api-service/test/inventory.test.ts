import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildInventory, countCodeFiles } from "../src/generation/inventory.js";

let base: string;

/** Writes `files` (POSIX paths) under a fresh directory inside `base` and returns it. */
function tree(name: string, files: Record<string, string>): string {
  const root = join(base, name);
  for (const [path, content] of Object.entries(files)) {
    const target = join(root, ...path.split("/"));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  return root;
}

const README = "# acme widgets\n\nWidgets for everyone.\n";
const PACKAGE_JSON = '{ "name": "acme-widgets", "main": "src/index.ts" }\n';
const INDEX_TS = 'export { widget } from "./widget.js";\n';
// Built from its code point: a raw NUL in this file would make git treat it as binary.
const NUL = String.fromCharCode(0);

let repo: string;

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "clavis-inventory-"));
  repo = tree("repo", {
    ".github/workflows/ci.yml": "on: push\n",
    Dockerfile: "FROM node:22\n",
    LICENSE: "MIT\n",
    "README.md": README,
    // Listed, but only one README is read: a translation would spend the budget.
    "README.zh.md": "# acme widgets (Chinese)\n",
    // An entry point by name, but its NUL byte marks it binary.
    "app.py": `print('hi')${NUL}\n`,
    "cmd/server/main.go": "package main\n",
    "docs/guide.md": "# Guide\n",
    // A manifest three directories deep: listed, not read.
    "examples/basic/app/package.json": '{ "name": "example" }\n',
    // An entry point with nothing in it: listed, not read.
    "main.py": "  \n",
    "package.json": PACKAGE_JSON,
    "packages/core/package.json": '{ "name": "@acme/core" }\n',
    "src/index.test.ts": "test\n",
    "src/index.ts": INDEX_TS,
    "src/main.css": "body {}\n",
    "tsconfig.json": "{}\n",
    // Everything below is on the ignore list.
    ".git/HEAD": "ref: refs/heads/main\n",
    "node_modules/left-pad/index.js": "module.exports = 1;\n",
    "dist/bundle.js": "bundled\n",
    "src/vendor/lib.js": "vendored\n",
    "__pycache__/app.cpython-312.pyc": "bytecode\n",
    "pnpm-lock.yaml": "lockfileVersion: 9\n",
    "assets/logo.png": "png\n",
    "public/app.min.js": "minified\n",
    "public/theme.min.css": "minified\n",
    "public/app.js.map": "{}\n",
  });
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

describe("buildInventory", () => {
  it("lists every file outside the ignore list, by path, with its size and language", async () => {
    const inventory = await buildInventory(repo);

    expect(inventory.files.map((file) => file.path)).toEqual([
      ".github/workflows/ci.yml",
      "Dockerfile",
      "LICENSE",
      "README.md",
      "README.zh.md",
      "app.py",
      "cmd/server/main.go",
      "docs/guide.md",
      "examples/basic/app/package.json",
      "main.py",
      "package.json",
      "packages/core/package.json",
      "src/index.test.ts",
      "src/index.ts",
      "src/main.css",
      "tsconfig.json",
    ]);
    expect(inventory.totalFiles).toBe(16);
    expect(inventory.truncated).toBe(false);
    expect(inventory.files).toContainEqual({
      path: "src/index.ts",
      sizeBytes: Buffer.byteLength(INDEX_TS),
      language: "TypeScript",
    });
    expect(Object.fromEntries(inventory.files.map((file) => [file.path, file.language]))).toEqual({
      ".github/workflows/ci.yml": "YAML",
      Dockerfile: "Dockerfile",
      LICENSE: null,
      "README.md": "Markdown",
      "README.zh.md": "Markdown",
      "app.py": "Python",
      "cmd/server/main.go": "Go",
      "docs/guide.md": "Markdown",
      "examples/basic/app/package.json": "JSON",
      "main.py": "Python",
      "package.json": "JSON",
      "packages/core/package.json": "JSON",
      "src/index.test.ts": "TypeScript",
      "src/index.ts": "TypeScript",
      "src/main.css": "CSS",
      "tsconfig.json": "JSON",
    });
  });

  it("reads one README first, then manifests, configs and entry points", async () => {
    const inventory = await buildInventory(repo);

    expect(inventory.highSignal.map((file) => file.path)).toEqual([
      "README.md",
      "package.json",
      "Dockerfile",
      "tsconfig.json",
      "src/index.ts",
      "cmd/server/main.go",
      "packages/core/package.json",
    ]);
    expect(inventory.highSignal[0]).toEqual({ path: "README.md", content: README });
    expect(inventory.highSignal[1]).toEqual({ path: "package.json", content: PACKAGE_JSON });
  });

  it("caps the listing at maxFiles, keeping the shallowest files, and still counts them all", async () => {
    const root = tree("deep", {
      "z.ts": "z\n",
      "top.ts": "top\n",
      "a/mid.ts": "mid\n",
      "a/b/c/deep.ts": "deep\n",
    });

    const two = await buildInventory(root, { maxFiles: 2 });
    expect(two.files.map((file) => file.path)).toEqual(["top.ts", "z.ts"]);
    expect(two.totalFiles).toBe(4);
    expect(two.truncated).toBe(true);

    const three = await buildInventory(root, { maxFiles: 3 });
    expect(three.files.map((file) => file.path)).toEqual(["a/mid.ts", "top.ts", "z.ts"]);
  });

  it("cuts each high-signal file and the total to their byte budgets, on a character boundary", async () => {
    // 2-byte characters: an odd byte budget lands inside one of them.
    const root = tree("budget", {
      "README.md": "é".repeat(100),
      "package.json": "x".repeat(100),
      "go.mod": "y".repeat(100),
    });

    const perFile = await buildInventory(root, { maxHighSignalFileBytes: 51 });
    const readme = perFile.highSignal[0];
    expect(readme?.path).toBe("README.md");
    expect(readme?.content).toBe("é".repeat(25));

    const total = await buildInventory(root, {
      maxHighSignalFileBytes: 60,
      maxHighSignalBytes: 130,
    });
    expect(total.highSignal).toEqual([
      { path: "README.md", content: "é".repeat(30) },
      { path: "go.mod", content: "y".repeat(60) },
      { path: "package.json", content: "x".repeat(10) },
    ]);
  });

  it("never follows a symbolic link out of the checkout", async () => {
    const outside = tree("outside", { "secret.ts": "another tenant's code\n" });
    const root = tree("linked", { "README.md": "# linked\n" });
    // A junction needs no privileges on Windows; elsewhere the type is ignored.
    symlinkSync(outside, join(root, "escape"), "junction");

    const inventory = await buildInventory(root);

    expect(inventory.files.map((file) => file.path)).toEqual(["README.md"]);
    expect(inventory.totalFiles).toBe(1);
  });
});

describe("countCodeFiles", () => {
  it("counts the listed files a program could be written in, tests included", () => {
    const listed = (paths: string[]) => ({
      files: paths.map((path) => ({ path, sizeBytes: 1, language: null })),
      totalFiles: paths.length,
      truncated: false,
      highSignal: [],
    });

    expect(countCodeFiles(listed(["README.md", "license", "package.json", ".npmrc"]))).toBe(0);
    // sindresorhus/is at e9c026c, as the inventory lists it (header.gif is never listed).
    const is = [
      ".editorconfig",
      ".gitattributes",
      ".github/security.md",
      ".github/workflows/main.yml",
      ".gitignore",
      ".npmrc",
      "AGENTS.md",
      "CLAUDE.md",
      "license",
      "package.json",
      "readme.md",
      "source/index.ts",
      "source/types.ts",
      "source/utilities.ts",
      "test/test.ts",
      "test/tsconfig.json",
      "test/type-tests.ts",
      "tsconfig.json",
    ];
    expect(countCodeFiles(listed(is))).toBe(5);
    expect(
      countCodeFiles(listed(["cmd/app/main.go", "lib/x.rb", "web/app.vue", "a.h", "b.sql"])),
    ).toBe(2);
  });
});
