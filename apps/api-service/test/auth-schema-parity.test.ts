import { describe, expect, it } from "vitest";
import { getTableColumns, type Table } from "drizzle-orm";
import { getAuthTables } from "better-auth/db";
import { auth } from "../src/auth/auth.cli.js";
import * as authSchema from "../src/db/auth-schema.js";

/**
 * `@better-auth/cli` lags better-auth core (there is no CLI release matching
 * 1.7.x), so a core upgrade can start requiring a column the generator never
 * emitted. That drift is invisible until a real sign-in fails at runtime with
 * `The field "…" does not exist in the schema for the model "…"`.
 *
 * This asks better-auth itself which fields it expects for the configured
 * plugins and asserts our Drizzle tables cover them, so the skew fails in CI
 * instead of during OAuth.
 */
describe("better auth schema parity", () => {
  const tables = getAuthTables(auth.options);
  const drizzleTables = authSchema as unknown as Record<string, Table | undefined>;

  for (const [model, def] of Object.entries(tables)) {
    it(`the "${model}" table has every field better-auth expects`, () => {
      const table = drizzleTables[def.modelName];
      expect(table, `no Drizzle table exported for model "${def.modelName}"`).toBeDefined();

      // Compare schema property names (camelCase on both sides), not database
      // column names — the generated file maps e.g. accountId -> "account_id".
      const columns = Object.keys(getTableColumns(table!));
      for (const field of Object.keys(def.fields)) {
        expect(columns, `${def.modelName}.${field}`).toContain(field);
      }
    });
  }
});
