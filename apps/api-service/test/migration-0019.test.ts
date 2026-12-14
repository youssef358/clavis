import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { readMigrationFiles, type MigrationMeta } from "drizzle-orm/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Db } from "../src/db/client.js";
import { derivedTestDatabaseName, testDatabase, withDatabase } from "./helpers/test-db-name.js";

// The migration that adds the scheduled refresh makes every public wiki already published due at
// once, leaves every other repository unscheduled, and pays for every existing revision from the
// members' cap. Applied here to a database of this suite's own, migrated up to the migration
// before it and holding such rows.

const MIGRATIONS_FOLDER = fileURLToPath(new URL("../drizzle", import.meta.url));
const TAG = "0019_scheduled_refresh";

const journal = JSON.parse(
  readFileSync(new URL("../drizzle/meta/_journal.json", import.meta.url), "utf8"),
) as { entries: Array<{ idx: number; tag: string }> };
const MIGRATIONS: MigrationMeta[] = readMigrationFiles({ migrationsFolder: MIGRATIONS_FOLDER });
const AT = journal.entries.findIndex((entry) => entry.tag === TAG);

const { name: TEST_DB, ownerUrl: OWNER_URL } = testDatabase();
/** Derived from the worktree's test database, so it is never another worktree's. */
const DB_NAME = derivedTestDatabaseName(TEST_DB, "schedule");
const DB_URL = withDatabase(OWNER_URL, DB_NAME);

const ORG = "org_schedule";
const USER = "user_schedule";

let server: Db;
let closeServer: () => Promise<void>;
let owner: Db;
let closeOwner: () => Promise<void>;

/** Applies one migration's statements in one transaction, as the migrator does. */
async function apply(db: Db, migration: MigrationMeta): Promise<void> {
  await db.transaction(async (tx) => {
    for (const statement of migration.sql) {
      if (statement.trim() !== "") await tx.execute(sql.raw(statement));
    }
  });
}

/** One value of the first row `query` returns. */
async function only<T>(query: ReturnType<typeof sql>, column: string): Promise<T> {
  const rows = await owner.execute<Record<string, T>>(query);
  return rows[0]![column]!;
}

/** A repository in the Workspace of ORG, with a published revision when `published`. */
async function repository(
  githubId: string,
  visibility: "public" | "private",
  published: boolean,
): Promise<{ repoId: string; revisionId: string | null }> {
  const repoId = await only<string>(
    sql`INSERT INTO repos (github_id, full_name, visibility, default_branch)
        VALUES (${githubId}, ${`acme/${githubId}`}, ${visibility}, 'main')
        RETURNING id`,
    "id",
  );
  if (!published) return { repoId, revisionId: null };
  const revisionOrgId = visibility === "public" ? null : ORG;
  const revisionId = await only<string>(
    sql`INSERT INTO wiki_revisions (repo_id, org_id, commit_sha, generator_version, status, key_source)
        VALUES (${repoId}, ${revisionOrgId}, ${"a".repeat(40)}, 'schedule', 'published',
          ${visibility === "public" ? "platform" : "org"})
        RETURNING id`,
    "id",
  );
  if (visibility === "public") {
    await owner.execute(
      sql`UPDATE repos SET published_revision_id = ${revisionId} WHERE id = ${repoId}`,
    );
  }
  await owner.execute(sql`
    INSERT INTO workspace_repos (org_id, repo_id, added_by, published_revision_id)
    VALUES (${ORG}, ${repoId}, ${USER}, ${visibility === "public" ? null : revisionId})
  `);
  return { repoId, revisionId };
}

/** The constraint a refused statement names. */
async function refusedBy(statement: ReturnType<typeof sql>): Promise<string> {
  try {
    await owner.execute(statement);
  } catch (error) {
    const cause = (error as { cause?: { constraint_name?: string } }).cause;
    return cause?.constraint_name ?? String(error);
  }
  return "accepted";
}

beforeAll(async () => {
  expect(AT).toBeGreaterThan(0);
  ({ db: server, close: closeServer } = createDb(OWNER_URL));
  await server.execute(sql`DROP DATABASE IF EXISTS ${sql.identifier(DB_NAME)} WITH (FORCE)`);
  await server.execute(sql`CREATE DATABASE ${sql.identifier(DB_NAME)}`);
  ({ db: owner, close: closeOwner } = createDb(DB_URL));
  for (const migration of MIGRATIONS.slice(0, AT)) await apply(owner, migration);
  await owner.execute(sql`
    INSERT INTO organization (id, name, slug, created_at) VALUES (${ORG}, ${ORG}, ${ORG}, now())
  `);
}, 120_000);

afterAll(async () => {
  await closeOwner?.();
  await server?.execute(sql`DROP DATABASE IF EXISTS ${sql.identifier(DB_NAME)} WITH (FORCE)`);
  await closeServer?.();
});

describe(`migration ${TAG}`, () => {
  let publishedPublic: { repoId: string; revisionId: string | null };
  let unpublishedPublic: { repoId: string; revisionId: string | null };
  let privateRepo: { repoId: string; revisionId: string | null };
  let quarantined: { repoId: string; revisionId: string | null };

  beforeAll(async () => {
    publishedPublic = await repository("schedule-public", "public", true);
    unpublishedPublic = await repository("schedule-unpublished", "public", false);
    privateRepo = await repository("schedule-private", "private", true);
    // A public wiki quarantined because its repository now reads as private: it keeps its
    // pointer, and is restored if the repository turns public again.
    quarantined = await repository("schedule-quarantined", "public", true);
    await owner.execute(
      sql`UPDATE repos SET visibility = 'private' WHERE id = ${quarantined.repoId}`,
    );
    await owner.execute(sql`
      INSERT INTO generation_runs (org_id, repo_id, trigger, triggered_by, workflow_id, status)
      VALUES (${ORG}, ${privateRepo.repoId}, 'refresh', ${USER}, 'generate-wiki:x/1', 'succeeded')
    `);
    await apply(owner, MIGRATIONS[AT]!);
  });

  it("makes every published public wiki due at once, a quarantined one too, and nothing else", async () => {
    const rows = await owner.execute<{ id: string; due: boolean }>(sql`
      SELECT id, refresh_due_at IS NOT NULL AND refresh_due_at <= now() AS due FROM repos
    `);
    expect(new Map(rows.map((row) => [row.id, row.due]))).toEqual(
      new Map([
        [publishedPublic.repoId, true],
        [unpublishedPublic.repoId, false],
        [privateRepo.repoId, false],
        [quarantined.repoId, true],
      ]),
    );
    const schedules = await owner.execute<{ interval: unknown; due: unknown }>(sql`
      SELECT refresh_interval_hours AS interval, refresh_due_at AS due FROM workspace_repos
    `);
    // The published repositories' Workspace entries: no private schedule is set by itself.
    expect(schedules).toEqual([
      { interval: null, due: null },
      { interval: null, due: null },
      { interval: null, due: null },
    ]);
  });

  it("pays for every existing revision from the members' cap", async () => {
    const budgets = await owner.execute<{ schedule_budget: boolean }>(sql`
      SELECT schedule_budget FROM wiki_revisions
    `);
    expect(budgets.map((row) => row.schedule_budget)).toEqual([false, false, false]);
  });

  it("keeps the scheduler's budget to public revisions", async () => {
    expect(
      await refusedBy(
        sql`UPDATE wiki_revisions SET schedule_budget = true WHERE id = ${privateRepo.revisionId}`,
      ),
    ).toBe("wiki_revisions_schedule_budget_ck");
    expect(
      await refusedBy(
        sql`UPDATE wiki_revisions SET schedule_budget = true WHERE id = ${publishedPublic.revisionId}`,
      ),
    ).toBe("accepted");
  });

  it("bounds a private schedule to 1 hour to 90 days, with a due time exactly when it is on", async () => {
    const repoId = privateRepo.repoId;
    const set = (hours: number | null, due: ReturnType<typeof sql>) =>
      refusedBy(sql`
        UPDATE workspace_repos SET refresh_interval_hours = ${hours}, refresh_due_at = ${due}
        WHERE repo_id = ${repoId}
      `);
    expect(await set(0, sql`now()`)).toBe("workspace_repos_refresh_interval_ck");
    expect(await set(2161, sql`now()`)).toBe("workspace_repos_refresh_interval_ck");
    expect(await set(24, sql`NULL`)).toBe("workspace_repos_refresh_due_ck");
    expect(await set(null, sql`now()`)).toBe("workspace_repos_refresh_due_ck");
    expect(await set(1, sql`now()`)).toBe("accepted");
    expect(await set(2160, sql`now()`)).toBe("accepted");
    expect(await set(null, sql`NULL`)).toBe("accepted");
  });

  it("records a scheduled run with no member, and every other run with one", async () => {
    const run = (trigger: string, user: string | null) =>
      refusedBy(sql`
        INSERT INTO generation_runs (org_id, repo_id, trigger, triggered_by, workflow_id, status)
        VALUES (${ORG}, ${privateRepo.repoId}, ${trigger}, ${user}, ${`w-${trigger}-${user}`}, 'failed')
      `);
    expect(await run("scheduled", null)).toBe("accepted");
    expect(await run("scheduled", USER)).toBe("generation_runs_triggered_by_ck");
    expect(await run("refresh", null)).toBe("generation_runs_triggered_by_ck");
    expect(await run("push", USER)).toBe("generation_runs_trigger_ck");
  });

  it("holds the Platform's runs apart, one running row per execution", async () => {
    const run = (status: string) =>
      refusedBy(sql`
        INSERT INTO platform_refresh_runs (repo_id, commit_sha, workflow_id, status)
        VALUES (${publishedPublic.repoId}, ${"b".repeat(40)}, 'generate-wiki:platform:x/1', ${status})
      `);
    expect(await run("running")).toBe("accepted");
    expect(await run("running")).toBe("platform_refresh_runs_running_uq");
    expect(await run("queued")).toBe("platform_refresh_runs_status_ck");
    expect(await run("succeeded")).toBe("accepted");
  });

  it("adds the function that lists due private schedules, callable by app_user only", async () => {
    const [fn] = await owner.execute<{ definer: boolean; config: string[] | null }>(sql`
      SELECT prosecdef AS definer, proconfig AS config FROM pg_proc WHERE proname = 'due_private_refreshes'
    `);
    expect(fn?.definer).toBe(true);
    expect(fn?.config).toEqual(expect.arrayContaining(["row_security=off"]));
    const grants = await owner.execute<{ grantee: string }>(sql`
      SELECT grantee FROM information_schema.routine_privileges
      WHERE routine_name = 'due_private_refreshes' AND privilege_type = 'EXECUTE'
      ORDER BY grantee
    `);
    expect(grants.map((row) => row.grantee)).not.toContain("PUBLIC");
    expect(grants.map((row) => row.grantee)).toContain("app_user");
  });
});
