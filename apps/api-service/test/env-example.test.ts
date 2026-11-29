import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * `.env` is gitignored, so `.env.example` is the only list a fresh checkout has
 * of what to configure. A variable that src/config.ts reads but the example
 * omits is found on a new machine only when a process refuses to start, or,
 * when it has a default, never. These tests read the names out of the zod
 * schemas in src/config.ts, so the two files cannot drift apart unnoticed.
 */
const configPath = new URL("../src/config.ts", import.meta.url);
const exampleSource = readFileSync(new URL("../../../.env.example", import.meta.url), "utf8");

const ENV_NAME = /^[A-Z][A-Z0-9_]*$/;
/** zod calls whose first argument is an object literal of env var schemas. */
const SHAPE_CALLS = new Set(["object", "strictObject", "looseObject", "extend", "safeExtend"]);

/**
 * The env var names src/config.ts declares: every upper-case key of an object
 * literal passed to `z.object(…)` (or `.extend(…)`). Parsing the AST rather
 * than matching text keeps comments, strings and one-line fragments such as
 * `z.object({ DATABASE_URL: z.string() })` from fooling the extraction. Spread
 * elements (`...databaseEnv.shape`) have no name and are skipped: the fragment
 * they spread is visited where it is declared.
 */
function configKeys(): Set<string> {
  const file = ts.createSourceFile(
    "config.ts",
    readFileSync(configPath, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const keys = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      SHAPE_CALLS.has(node.expression.name.text)
    ) {
      const shape = node.arguments[0];
      if (shape && ts.isObjectLiteralExpression(shape)) {
        for (const property of shape.properties) {
          const name = property.name;
          if (
            name &&
            (ts.isIdentifier(name) || ts.isStringLiteral(name)) &&
            ENV_NAME.test(name.text)
          ) {
            keys.add(name.text);
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return keys;
}

/** Every uncommented `NAME=` line: what `cp .env.example .env` hands a new machine. */
const exampleNames = [...exampleSource.matchAll(/^([A-Z][A-Z0-9_]*)=/gm)].flatMap((m) =>
  m[1] ? [m[1]] : [],
);
const exampleKeys = new Set(exampleNames);

/** Read outside src/config.ts: by drizzle.config.ts and test/helpers/test-db.ts. */
const READ_ELSEWHERE = new Set([
  "DATABASE_URL_MIGRATIONS",
  "DATABASE_URL_TEST",
  "DATABASE_URL_TEST_MIGRATIONS",
]);

describe(".env.example", () => {
  const declared = configKeys();

  it("sees the config schemas' keys (guards the extraction itself)", () => {
    // Were the extraction to find nothing, the tests below would pass vacuously.
    for (const key of [
      "DATABASE_URL",
      "PORT",
      "MASTER_KEY",
      "PLATFORM_LLM_API_KEY",
      "REPO_CACHE_DIR",
      "GENERATION_MAX_PAGES",
    ]) {
      expect([...declared]).toContain(key);
    }
  });

  it("documents every variable src/config.ts reads", () => {
    const missing = [...declared].filter((key) => !exampleKeys.has(key)).sort();
    expect(missing).toEqual([]);
  });

  it("documents no variable that nothing reads", () => {
    const unread = [...exampleKeys]
      .filter((key) => !declared.has(key) && !READ_ELSEWHERE.has(key))
      .sort();
    expect(unread).toEqual([]);
  });

  it("documents the price of Clavis's key and its daily limits", () => {
    const spend = [
      "PLATFORM_LLM_INPUT_USD_PER_MTOK",
      "PLATFORM_LLM_OUTPUT_USD_PER_MTOK",
      "PLATFORM_PUBLIC_WIKIS_DAILY_CAP_USD",
      "GUARDRAIL_MAX_PUBLIC_WIKIS_PER_ORG_PER_DAY",
      "GUARDRAIL_ORG_PRIVATE_WIKIS_DAILY_BUDGET_USD",
      "GUARDRAIL_ORG_QUESTIONS_DAILY_BUDGET_USD",
    ];
    for (const key of spend) {
      expect([...declared]).toContain(key);
      expect([...exampleKeys]).toContain(key);
    }
  });

  it("documents each variable once", () => {
    // dotenv keeps the last of two lines, so a duplicate silently overrides the
    // line a reader would find first.
    const repeated = exampleNames.filter((key, i) => exampleNames.indexOf(key) !== i);
    expect(repeated).toEqual([]);
  });

  it("never names the Platform Key OPENROUTER_API_KEY", () => {
    // The OpenRouter provider reads OPENROUTER_API_KEY whenever it is handed an
    // undefined key, so a variable by that name would let a BYOK bug bill
    // private-repository Generation to the platform.
    expect([...declared, ...exampleKeys]).not.toContain("OPENROUTER_API_KEY");
  });
});
