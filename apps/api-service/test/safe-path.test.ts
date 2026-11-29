import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveInsideRoot } from "../src/clone/safe-path.js";

let root: string;
let sibling: string;

beforeAll(() => {
  const base = mkdtempSync(join(tmpdir(), "clavis-safe-"));
  root = join(base, "checkout");
  sibling = join(base, "other-tenant");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(sibling, { recursive: true });
  writeFileSync(join(root, "src", "index.ts"), "export {};");
  writeFileSync(join(sibling, "secrets.txt"), "another tenant's code");
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(sibling, { recursive: true, force: true });
});

describe("resolveInsideRoot", () => {
  it("resolves a normal relative path", () => {
    expect(resolveInsideRoot(root, "src/index.ts")).toBe(join(root, "src", "index.ts"));
  });

  it("normalises redundant segments that stay inside", () => {
    expect(resolveInsideRoot(root, "./src/../src/index.ts")).toBe(join(root, "src", "index.ts"));
  });

  it.each([
    "../other-tenant/secrets.txt",
    "src/../../other-tenant/secrets.txt",
    "..",
    "/etc/passwd",
    `..${sep}other-tenant`,
  ])("rejects the escape %s", (candidate) => {
    expect(() => resolveInsideRoot(root, candidate)).toThrow(/outside/i);
  });

  it("rejects a sibling directory that shares a name prefix", () => {
    // `<root>-evil` starts with `<root>` as a string but is not inside it.
    expect(() => resolveInsideRoot(root, join("..", "checkout-evil", "x"))).toThrow(/outside/i);
  });
});
