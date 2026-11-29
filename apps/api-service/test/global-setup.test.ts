import { fileURLToPath } from "node:url";
import { readMigrationFiles } from "drizzle-orm/migrator";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { setupTestDatabase } from "./global-setup.js";
import {
  createTestDatabase,
  dropTestDatabase,
  grantAppUser,
  migrateTestDatabase,
  prepareTestDatabase,
} from "./helpers/test-db.js";
import { derivedTestDatabaseName, testDatabase, withDatabase } from "./helpers/test-db-name.js";

const MIGRATIONS = readMigrationFiles({
  migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)),
}).length;

const own = testDatabase();
/** A database of this suite's own, derived from the worktree's, so no other worktree meets it. */
const SCRATCH = derivedTestDatabaseName(own.name, "setup");
const SCRATCH_OWNER = withDatabase(own.ownerUrl, SCRATCH);
const SCRATCH_APP = withDatabase(own.appUrl, SCRATCH);
/** SCRATCH, `__` and more: derived from SCRATCH, so dropping SCRATCH drops it. */
const CHILD = derivedTestDatabaseName(own.name, "setup__child");
/** One underscore: not derived from SCRATCH, so dropping SCRATCH keeps it. */
const SIBLING = derivedTestDatabaseName(own.name, "setup_kept");

/** Runs `query` on a connection of its own to `url`, then closes it. */
async function withConnection<T>(url: string, query: (sql: postgres.Sql) => Promise<T>) {
  const sql = postgres(url, { max: 1, onnotice: () => undefined });
  try {
    return await query(sql);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

/** The databases among `names` that exist, in name order. */
function existing(...names: string[]): Promise<string[]> {
  return withConnection(withDatabase(own.ownerUrl, "postgres"), async (sql) => {
    const rows = await sql<{ datname: string }[]>`
      SELECT datname FROM pg_database WHERE datname IN ${sql(names)} ORDER BY datname
    `;
    return rows.map((row) => row.datname);
  });
}

/** How many migrations `url`'s database records. */
function recordedMigrations(url: string): Promise<number> {
  return withConnection(url, async (sql) => {
    const [row] = await sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM drizzle.__drizzle_migrations
    `;
    return row?.count ?? 0;
  });
}

async function dropAll(): Promise<void> {
  await dropTestDatabase(SCRATCH_OWNER);
  await dropTestDatabase(withDatabase(own.ownerUrl, SIBLING));
}

beforeAll(dropAll, 60_000);
afterAll(dropAll, 60_000);

describe("prepareTestDatabase", () => {
  it("creates a missing database, grants app_user and applies every migration", async () => {
    expect(await existing(SCRATCH)).toEqual([]);

    expect(await prepareTestDatabase(SCRATCH_OWNER)).toBe(true);

    expect(await existing(SCRATCH)).toEqual([SCRATCH]);
    expect(await recordedMigrations(SCRATCH_OWNER)).toBe(MIGRATIONS);
    // app_user reaches the migrated tables through the grants, and stays bound by RLS.
    const app = await withConnection(SCRATCH_APP, async (sql) => {
      const [row] = await sql<{ repos: number; superuser: boolean }[]>`
        SELECT (SELECT count(*)::int FROM repos) AS repos,
               (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS superuser
      `;
      return row;
    });
    expect(app).toEqual({ repos: 0, superuser: false });
  }, 60_000);

  it("is idempotent: a second run creates nothing and records no migration", async () => {
    expect(await prepareTestDatabase(SCRATCH_OWNER)).toBe(false);

    expect(await existing(SCRATCH)).toEqual([SCRATCH]);
    expect(await recordedMigrations(SCRATCH_OWNER)).toBe(MIGRATIONS);
  }, 60_000);
});

describe("createTestDatabase", () => {
  it("creates a database once when runs create it concurrently", async () => {
    await dropTestDatabase(SCRATCH_OWNER);

    const created = await Promise.all(
      Array.from({ length: 4 }, () => createTestDatabase(SCRATCH_OWNER)),
    );

    expect(created.filter(Boolean)).toHaveLength(1);
    expect(await existing(SCRATCH)).toEqual([SCRATCH]);
  }, 60_000);
});

describe("dropTestDatabase", () => {
  it("drops the database and those derived from it, and no other", async () => {
    await createTestDatabase(SCRATCH_OWNER);
    await createTestDatabase(withDatabase(own.ownerUrl, CHILD));
    await createTestDatabase(withDatabase(own.ownerUrl, SIBLING));

    expect(await dropTestDatabase(SCRATCH_OWNER)).toEqual([SCRATCH, CHILD]);

    expect(await existing(SCRATCH, CHILD, SIBLING)).toEqual([SIBLING]);
    expect(await dropTestDatabase(SCRATCH_OWNER)).toEqual([]);
  }, 60_000);

  it("refuses clavis and every other database before connecting", async () => {
    // Port 1 refuses every connection: the refusal below comes before any attempt.
    for (const name of ["clavis", "postgres", "clavis_testing"]) {
      const url = `postgres://postgres:postgres@127.0.0.1:1/${name}`;

      await expect(dropTestDatabase(url), name).rejects.toThrow(/is not a test database/);
      await expect(createTestDatabase(url), name).rejects.toThrow(/is not a test database/);
      await expect(grantAppUser(url), name).rejects.toThrow(/is not a test database/);
      await expect(prepareTestDatabase(url), name).rejects.toThrow(/is not a test database/);
      expect(() => migrateTestDatabase(url), name).toThrow(/is not a test database/);
    }
  });
});

describe("the global setup", () => {
  it("lets the run go on when Postgres refuses the connection, and says so", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      for (const host of ["127.0.0.1", "localhost"]) {
        await expect(
          setupTestDatabase({
            DATABASE_URL_TEST: `postgres://app_user:app_user@${host}:1/clavis_test_refused`,
            DATABASE_URL_TEST_MIGRATIONS: `postgres://postgres:postgres@${host}:1/clavis_test_refused`,
          }),
          host,
        ).resolves.toBeUndefined();
      }

      expect(warn).toHaveBeenCalledTimes(2);
      expect(warn.mock.calls.flat().join("\n")).toMatch(
        /^test database clavis_test_refused: Postgres refused the connection/,
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("fails the run on any other error", async () => {
    const wrong = new URL(own.ownerUrl);
    wrong.password = "not-the-password";

    await expect(
      setupTestDatabase({
        DATABASE_URL_TEST: own.appUrl,
        DATABASE_URL_TEST_MIGRATIONS: wrong.toString(),
      }),
    ).rejects.toThrow(/password authentication failed/);
  });
});
