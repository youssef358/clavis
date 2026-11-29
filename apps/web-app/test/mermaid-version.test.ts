// @vitest-environment node
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The worker validates every diagram with mermaid 12.1.0 before it is published, so the
// browser must render with exactly that version, or a diagram that passed validation could
// fail (or render differently) for readers.
const MERMAID_VERSION = "12.1.0";

function readJson(relative: string): unknown {
  return JSON.parse(readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8"));
}

function mermaidSpec(manifest: unknown): unknown {
  const { dependencies } = manifest as { dependencies?: Record<string, string> };
  return dependencies?.mermaid;
}

describe("mermaid version", () => {
  it("is pinned exactly, to the same version, in the web-app and in api-service", () => {
    expect(mermaidSpec(readJson("../package.json"))).toBe(MERMAID_VERSION);
    expect(mermaidSpec(readJson("../../api-service/package.json"))).toBe(MERMAID_VERSION);
  });

  it("is the version installed for both", () => {
    for (const app of ["../", "../../api-service/"]) {
      const installed = readJson(`${app}node_modules/mermaid/package.json`) as { version: string };
      expect(installed.version, app).toBe(MERMAID_VERSION);
    }
  });
});
