const { existsSync } = require("node:fs");
const { dirname, join } = require("node:path");

/*
 * packages/shared is written for NodeNext, because api-service runs its source as
 * it is: a relative import names the emitted file, so `export * from "./wiki.js"`
 * means wiki.ts. TypeScript, tsx and Vite resolve that. Turbopack (Next 16.4)
 * does not ("Module not found: Can't resolve './wiki.js'"), and its resolveAlias
 * resolves a relative target against the app, not the importing file.
 *
 * next.config.ts applies this webpack-style loader to packages/shared/src only. It
 * rewrites a relative ".js" specifier to ".ts" when that .ts file exists beside the
 * importing file, and leaves every other specifier alone.
 */
const SPECIFIER = /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(["'])(\.\.?\/[^"'\n]+)\.js\2/g;

module.exports = function nodenextSpecifiers(source) {
  const dir = dirname(this.resourcePath);
  return source.replace(SPECIFIER, (specifier, lead, quote, stem) =>
    existsSync(join(dir, `${stem}.ts`)) ? `${lead}${quote}${stem}.ts${quote}` : specifier,
  );
};
