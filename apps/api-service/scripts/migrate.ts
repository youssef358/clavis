// Applies the pending Drizzle migrations: the command of the compose `migrate` service, which
// runs once before the api and the worker start.
//
//   node --import tsx scripts/migrate.ts     # from apps/api-service, as the image runs it
//
// It is drizzle-orm's own migrator, the one `drizzle-kit migrate` (db:migrate) calls, with the
// same bookkeeping table (drizzle.__drizzle_migrations), so either may run first and the other
// then finds nothing to do. It exists because drizzle-kit is a devDependency, which the image
// leaves out. Like drizzle-kit, it decides by the newest recorded migration's timestamp, so a
// migration is never edited or regenerated once a database has it.
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { ZodError } from "zod";
import { loadEnv } from "../src/load-env.js";

loadEnv();

// Dynamic import: loadEnv() must run before any module reads process.env at import time.
const { parseMigrateConfig } = await import("../src/config.js");

/** drizzle-kit's output folder (drizzle.config.ts), found from this file, whatever the cwd. */
const MIGRATIONS_FOLDER = fileURLToPath(new URL("../drizzle", import.meta.url));

/** How many migrations the database records; none before the first migration ran. */
async function recordedMigrations(sql: postgres.Sql): Promise<number> {
  // Two queries: Postgres resolves every table a statement names before it runs, so one
  // statement cannot both test for the table and count its rows.
  const [table] = await sql<{ present: boolean }[]>`
    SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS present
  `;
  if (!table?.present) return 0;
  const [row] = await sql<{ count: number }[]>`
    SELECT count(*)::int AS count FROM drizzle.__drizzle_migrations
  `;
  return row?.count ?? 0;
}

async function main(): Promise<void> {
  const { migrationsUrl } = parseMigrateConfig(process.env);
  const known = readMigrationFiles({ migrationsFolder: MIGRATIONS_FOLDER }).length;
  // One connection: the migrator applies every pending migration in one transaction.
  // Postgres's NOTICEs ("schema drizzle already exists, skipping") are not news.
  const sql = postgres(migrationsUrl, { max: 1, onnotice: () => undefined });
  try {
    const before = await recordedMigrations(sql);
    await migrate(drizzle(sql), { migrationsFolder: MIGRATIONS_FOLDER });
    const after = await recordedMigrations(sql);
    const done = after === before ? "up to date" : `applied ${after - before}`;
    console.log(`migrate: ${done}; ${after} of ${known} migrations recorded`);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

/** Why it failed, in one line, without a failed query's text or any variable's value. */
function reasonOf(error: unknown): string {
  // zod names the variable and leaves its value out.
  if (error instanceof ZodError) {
    return error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ");
  }
  // A failed migration's error quotes the whole statement; the database's reason is on `cause`.
  const reason = error instanceof Error && error.cause instanceof Error ? error.cause : error;
  // A refused connection is an AggregateError with an empty message and one error per
  // address tried (::1, 127.0.0.1).
  if (reason instanceof AggregateError && reason.message === "") {
    return reason.errors
      .map((inner: unknown) => (inner instanceof Error ? inner.message : "unknown error"))
      .join("; ");
  }
  return reason instanceof Error ? reason.message : "a non-Error value was thrown";
}

try {
  await main();
} catch (error) {
  // Non-zero: compose then starts neither the api nor the worker (they wait for this
  // service to complete successfully).
  console.error(`migrate: failed: ${reasonOf(error)}`);
  process.exitCode = 1;
}
