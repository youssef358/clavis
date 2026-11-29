// @vitest-environment node
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

type Loader = (this: { resourcePath: string }, source: string) => string;

const require = createRequire(import.meta.url);
const loader = require("../nodenext-specifiers-loader.cjs") as Loader;

const SHARED_SRC = fileURLToPath(new URL("../../../packages/shared/src/", import.meta.url));
const INDEX = join(SHARED_SRC, "index.ts");

function rewrite(source: string, resourcePath = INDEX): string {
  return loader.call({ resourcePath }, source);
}

/** Every relative specifier in a module's import/export statements. */
function relativeSpecifiers(source: string): string[] {
  return [...source.matchAll(/(?:from\s*|import\s*\(\s*|import\s+)["'](\.\.?\/[^"']+)["']/g)].map(
    (match) => match[1] ?? "",
  );
}

describe("nodenext-specifiers-loader", () => {
  it("points every relative import of packages/shared at a file that exists", () => {
    const files = readdirSync(SHARED_SRC).filter((name) => name.endsWith(".ts"));
    expect(files).toContain("index.ts");
    let checked = 0;
    for (const name of files) {
      const path = join(SHARED_SRC, name);
      for (const specifier of relativeSpecifiers(rewrite(readFileSync(path, "utf8"), path))) {
        expect(existsSync(join(dirname(path), specifier)), `${name}: ${specifier}`).toBe(true);
        checked += 1;
      }
    }
    // index.ts re-exports the other modules, so there is something to check.
    expect(checked).toBeGreaterThan(0);
  });

  it("rewrites every import and export form that names a .ts file", () => {
    const source = [
      'export * from "./wiki.js";',
      "export { generationNotificationPayload } from './index.js';",
      'import type { Citation } from "./wiki.js";',
      'import "./wiki.js";',
      'const lazy = import("./wiki.js");',
    ].join("\n");
    expect(rewrite(source)).toBe(
      [
        'export * from "./wiki.ts";',
        "export { generationNotificationPayload } from './index.ts';",
        'import type { Citation } from "./wiki.ts";',
        'import "./wiki.ts";',
        'const lazy = import("./wiki.ts");',
      ].join("\n"),
    );
  });

  it("leaves packages, missing .ts files and other extensions alone", () => {
    const source = [
      'import { z } from "zod";',
      'import { gone } from "./no-such-module.js";',
      'import data from "./data.json";',
      'import { x } from "./wiki.jsx";',
      'const text = "see ./wiki.js";',
    ].join("\n");
    expect(rewrite(source)).toBe(source);
  });
});
