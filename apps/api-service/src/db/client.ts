import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { sql } from "drizzle-orm";
import postgres from "postgres";
import * as schema from "./schema.js";

export type Db = PostgresJsDatabase<typeof schema>;
export type DbTx = Parameters<Parameters<Db["transaction"]>[0]>[0];
/** A connection or an open transaction: a read that works on either takes this. */
export type Queryable = Db | DbTx;

export function createDb(databaseUrl: string): { db: Db; close: () => Promise<void> } {
  const client = postgres(databaseUrl, { max: 10 });
  return { db: drizzle(client, { schema }), close: () => client.end({ timeout: 5 }) };
}

/**
 * Runs fn inside a transaction with the RLS org context set.
 * orgId === null means "no org" (platform context): org-scoped rows are
 * invisible; public rows (org_id IS NULL) remain readable/writable.
 * Every request handler AND every Temporal activity must use this — never
 * query org-scoped tables outside withOrgContext.
 * Inside fn, use the provided tx — never the outer db, whose queries run
 * outside the org context.
 */
export async function withOrgContext<T>(
  db: Db,
  orgId: string | null,
  fn: (tx: DbTx) => Promise<T>,
): Promise<T> {
  assertOrgId(orgId);
  return db.transaction(async (tx) => {
    await setOrgContext(tx, orgId);
    return fn(tx);
  });
}

/**
 * Sets the RLS org context for the rest of an open transaction, as withOrgContext does when it
 * opens one. For the flows that move an account between Organizations in one transaction
 * (src/auth): they read and write one Organization's rows, then another's. The same sentinels
 * are refused.
 */
export async function setOrgContext(tx: DbTx, orgId: string | null): Promise<void> {
  assertOrgId(orgId);
  // set_config with is_local=true scopes the setting to this transaction
  await tx.execute(sql`SELECT set_config('app.current_org_id', ${orgId ?? "~platform"}, true)`);
}

function assertOrgId(orgId: string | null): void {
  if (orgId === "" || orgId === "~platform" || orgId === "~public") {
    throw new Error("invalid orgId sentinel; pass null for the platform context");
  }
}
