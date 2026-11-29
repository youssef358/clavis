// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// apps/web-app/.env.example is the only list a fresh checkout has of what the web-app reads.
// The names are read out of the two files that read the environment, so the list cannot drift.

function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}

/** Every NAME that `pattern` captures in `text`. */
function names(text: string, pattern: RegExp): string[] {
  return [...text.matchAll(pattern)].flatMap((match) => (match[1] ? [match[1]] : []));
}

/** What the web-app reads: lib/env.ts's `env.NAME` and next.config.ts's `process.env.NAME`. */
const read = new Set([
  ...names(source("../lib/env.ts"), /\benv\.([A-Z][A-Z0-9_]*)/g),
  ...names(source("../next.config.ts"), /\bprocess\.env\.([A-Z][A-Z0-9_]*)/g),
]);

/** Every uncommented `NAME=` line of the template. */
const listed = new Set(names(source("../.env.example"), /^([A-Z][A-Z0-9_]*)=/gm));

describe("apps/web-app/.env.example", () => {
  it("sees what the web-app reads (guards the extraction itself)", () => {
    for (const name of ["API_INTERNAL_URL", "CHAT_INTERNAL_URL", "LEGAL_CONTACT_EMAIL"]) {
      expect(read.has(name), name).toBe(true);
    }
  });

  it("lists exactly the variables the web-app reads", () => {
    expect([...listed].sort()).toEqual([...read].sort());
  });

  it("leaves the contact address empty, so a copy publishes none by mistake", () => {
    expect(source("../.env.example")).toMatch(/^LEGAL_CONTACT_EMAIL=$/m);
  });
});
