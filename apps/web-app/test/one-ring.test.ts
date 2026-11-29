// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Rules that keep the components on the design system as components are added: every control
// draws the brand's one focus ring, and motion takes the brand's tokens. A class the shadcn CLI
// brings that breaks one fails here, with its file and line, until it is restyled.

const COMPONENTS = fileURLToPath(new URL("../components", import.meta.url));
const LIB = fileURLToPath(new URL("../lib", import.meta.url));

/** A second, translucent or destructive ring, or an outline removed even in forced colours. */
const RING_PATTERNS = [
  "ring-ring/",
  "ring-3",
  "ring-[3px]",
  "aria-invalid:ring",
  "ring-destructive",
  "outline-none",
] as const;

/** A duration or an easing that is not one of the brand's motion tokens. */
const MOTION_PATTERNS = [
  /\bduration-\d/,
  /\bease-(?:in|out|in-out|linear)\b/,
  /\bease-\[/,
] as const;

/** Each line of `source` that holds one of `patterns`, as "line: pattern". */
function findMatches(source: string, patterns: readonly (string | RegExp)[]): string[] {
  const found: string[] = [];
  source.split("\n").forEach((text, index) => {
    for (const pattern of patterns) {
      const hit = typeof pattern === "string" ? text.includes(pattern) : pattern.test(text);
      if (hit) found.push(`${index + 1}: ${String(pattern)}`);
    }
  });
  return found;
}

function sourceFiles(dir: string, extension: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path, extension);
    return entry.name.endsWith(extension) ? [path] : [];
  });
}

/**
 * Every match in components/**.tsx and lib/**.ts (the section links' classes live in lib), as
 * "components/…/file.tsx:line: pattern".
 */
function scan(patterns: readonly (string | RegExp)[]): string[] {
  const files = [...sourceFiles(COMPONENTS, ".tsx"), ...sourceFiles(LIB, ".ts")];
  return files.flatMap((file) => {
    const name = relative(join(COMPONENTS, ".."), file).replaceAll("\\", "/");
    return findMatches(readFileSync(file, "utf8"), patterns).map((match) => `${name}:${match}`);
  });
}

describe("the scan", () => {
  it("finds each ring pattern and each motion pattern, with its line", () => {
    const source = [
      'className="focus-visible:ring-3 focus-visible:ring-ring/50 outline-none"',
      'className="aria-invalid:ring-destructive/20 ring-[3px]"',
      'className="duration-200 ease-in-out ease-[cubic-bezier(0.2,0,0,1)]"',
      'className="focus-visible:ring-2 focus-visible:ring-ring duration-(--duration-fast) ease-standard"',
    ].join("\n");
    expect(findMatches(source, RING_PATTERNS)).toEqual([
      "1: ring-ring/",
      "1: ring-3",
      "1: outline-none",
      "2: ring-[3px]",
      "2: aria-invalid:ring",
      "2: ring-destructive",
    ]);
    expect(findMatches(source, MOTION_PATTERNS)).toEqual([
      "3: /\\bduration-\\d/",
      "3: /\\bease-(?:in|out|in-out|linear)\\b/",
      "3: /\\bease-\\[/",
    ]);
  });
});

describe("the components", () => {
  it("draw only the brand's one focus ring", () => {
    expect(scan(RING_PATTERNS)).toEqual([]);
  });

  it("move on the brand's motion tokens", () => {
    expect(scan(MOTION_PATTERNS)).toEqual([]);
  });
});
