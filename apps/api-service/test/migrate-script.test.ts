import { execFile, execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { sql } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Db } from "../src/db/client.js";
import { setupTestDb } from "./helpers/test-db.js";
import { derivedTestDatabaseName, testDatabase, withDatabase } from "./helpers/test-db-name.js";

// scripts/migrate.ts is what the compose `migrate` service runs, in place of
// `drizzle-kit migrate` (a devDependency the image leaves out). Both must keep one
// history in drizzle.__drizzle_migrations, or whichever runs second re-applies the
// migrations the other recorded and fails on `relation … already exists`.

const execFileAsync = promisify(execFile);

const API_ROOT = fileURLToPath(new URL("..", import.meta.url));
const SCRIPT = fileURLToPath(new URL("../scripts/migrate.ts", import.meta.url));
const MIGRATIONS = readMigrationFiles({
  migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)),
});
/** What a complete history holds: one row per migration, as drizzle-orm computes it. */
const COMPLETE = MIGRATIONS.map((migration) => ({
  hash: migration.hash,
  createdAt: migration.folderMillis,
}));

/** The worktree's test database as its owner, the role migrations run as (helpers/test-db.ts). */
const { name: TEST_DB, ownerUrl: OWNER_URL } = testDatabase();

/**
 * A database of this suite's own, created empty and dropped afterwards. Derived from the
 * worktree's with `__`, which no worktree's own name contains, so it is never another's.
 */
const EMPTY_DB = derivedTestDatabaseName(TEST_DB, "migrate_script");
const EMPTY_URL = withDatabase(OWNER_URL, EMPTY_DB);

let owner: Db;
let closeOwner: () => Promise<void>;
let closeApp: () => Promise<void>;

/** The migration history a database records, oldest first. */
async function recorded(url: string): Promise<Array<{ hash: string; createdAt: number }>> {
  const { db, close } = createDb(url);
  try {
    const rows = await db.execute<{ hash: string; created_at: string }>(
      sql`SELECT hash, created_at FROM drizzle.__drizzle_migrations ORDER BY id`,
    );
    return rows.map((row) => ({ hash: row.hash, createdAt: Number(row.created_at) }));
  } finally {
    await close();
  }
}

/** Runs the script the way the image does: from apps/api-service, through tsx. */
async function runMigrate(url: string): Promise<{ code: number; stdout: string; stderr: string }> {
  // DATABASE_URL_MIGRATIONS is always set here, so a developer's .env (loadEnv never
  // overrides a variable already set) cannot point the script at another database.
  const options = {
    cwd: API_ROOT,
    env: { ...process.env, DATABASE_URL_MIGRATIONS: url },
    timeout: 60_000,
  };
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ["--import", "tsx", SCRIPT],
      options,
    );
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string };
    return { code: failed.code ?? -1, stdout: failed.stdout ?? "", stderr: failed.stderr ?? "" };
  }
}

/** `drizzle-kit migrate` against `url`, as the global setup runs it (db:migrate in CI). */
function runDrizzleKit(url: string): void {
  execSync("pnpm exec drizzle-kit migrate", {
    cwd: API_ROOT,
    env: { ...process.env, DATABASE_URL_MIGRATIONS: url },
    stdio: "inherit",
  });
}

/** The script's summary line: `migrate: <outcome>; <n> of <n> migrations recorded`. */
function summary(outcome: string): RegExp {
  const count = MIGRATIONS.length;
  return new RegExp(`^migrate: ${outcome}; ${count} of ${count} migrations recorded$`, "m");
}

beforeAll(async () => {
  // The global setup (test/global-setup.ts) migrated the worktree's test database with drizzle-kit.
  ({ close: closeApp } = setupTestDb());
  ({ db: owner, close: closeOwner } = createDb(OWNER_URL));
  await owner.execute(sql`DROP DATABASE IF EXISTS ${sql.identifier(EMPTY_DB)} WITH (FORCE)`);
  await owner.execute(sql`CREATE DATABASE ${sql.identifier(EMPTY_DB)}`);
}, 60_000);

afterAll(async () => {
  await owner.execute(sql`DROP DATABASE IF EXISTS ${sql.identifier(EMPTY_DB)} WITH (FORCE)`);
  await closeOwner();
  await closeApp();
});

describe("scripts/migrate.ts", () => {
  it("shares drizzle-kit's history: one row per migration, with the hash and time it computes", async () => {
    // drizzle-kit wrote these rows; the script's migrator compares with the same values.
    expect(await recorded(OWNER_URL)).toEqual(COMPLETE);
  });

  it("finds nothing to do on a database drizzle-kit migrated, and records nothing", async () => {
    const result = await runMigrate(OWNER_URL);

    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(summary("up to date"));
    expect(await recorded(OWNER_URL)).toEqual(COMPLETE);
  });

  it("migrates an empty database, after which drizzle-kit and the script find nothing to do", async () => {
    const first = await runMigrate(EMPTY_URL);

    expect(first.stderr).toBe("");
    expect(first.code).toBe(0);
    expect(first.stdout).toMatch(summary(`applied ${MIGRATIONS.length}`));
    expect(await recorded(EMPTY_URL)).toEqual(COMPLETE);

    runDrizzleKit(EMPTY_URL);
    expect(await recorded(EMPTY_URL)).toEqual(COMPLETE);

    const again = await runMigrate(EMPTY_URL);
    expect(again.code).toBe(0);
    expect(again.stdout).toMatch(summary("up to date"));
    expect(await recorded(EMPTY_URL)).toEqual(COMPLETE);
  }, 60_000);

  it("exits non-zero with the database's reason, never the connection's password", async () => {
    const password = "PASSWORD_MARKER_3b9e";

    const result = await runMigrate(`postgres://postgres:${password}@127.0.0.1:1/clavis_test`);

    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/^migrate: failed: .*ECONNREFUSED/m);
    expect(`${result.stdout}${result.stderr}`).not.toContain(password);
  });
});
