import { execFile } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Db } from "../src/db/client.js";
import { derivedTestDatabaseName, testDatabase, withDatabase } from "./helpers/test-db-name.js";
import { createTestDatabase, grantAppUser } from "./helpers/test-db.js";

// The one-off script runs on a database migration 0017 has not reached (its unique index on
// member.user_id refuses to apply while an account belongs to several Organizations), so this
// suite builds three: databases of their own, migrated to 0016 only. The first is seeded with the
// local shape (one account in Acme, org_qa_a and org_qa_b, plus a team it shares with someone
// who has an Organization of his own, and Organizations holding each spelling of a role); the
// second with the cases of an Organization left without an admin; the third with an account
// named twice in one Organization. The cases of each describe
// share its database and run in file order, each starting from the state the one before left:
// run them whole, not one alone.

const execFileAsync = promisify(execFile);

const API_ROOT = fileURLToPath(new URL("..", import.meta.url));
const SCRIPT = fileURLToPath(new URL("../scripts/keep-one-organization.ts", import.meta.url));
const MIGRATIONS = fileURLToPath(new URL("../drizzle", import.meta.url));

const { name: TEST_DB, ownerUrl: OWNER_URL } = testDatabase();
const OLD_DB = derivedTestDatabaseName(TEST_DB, "keep_one");
const OLD_URL = withDatabase(OWNER_URL, OLD_DB);
const ROLES_DB = derivedTestDatabaseName(TEST_DB, "keep_one_roles");
const ROLES_URL = withDatabase(OWNER_URL, ROLES_DB);
const TWICE_DB = derivedTestDatabaseName(TEST_DB, "keep_one_twice");
const TWICE_URL = withDatabase(OWNER_URL, TWICE_DB);

let owner: Db;
let closeOwner: () => Promise<void>;
/** The migrations folder as it was before 0017. */
let before0017: string;

/** A copy of the migrations folder without 0017 and anything after it. */
function migrationsBefore0017(): string {
  const folder = mkdtempSync(join(tmpdir(), "clavis-keep-one-"));
  cpSync(MIGRATIONS, folder, { recursive: true });
  const journalPath = join(folder, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as {
    entries: Array<{ idx: number; tag: string }>;
  };
  for (const entry of journal.entries.filter((e) => e.idx >= 17)) {
    rmSync(join(folder, `${entry.tag}.sql`));
  }
  journal.entries = journal.entries.filter((entry) => entry.idx < 17);
  writeFileSync(journalPath, JSON.stringify(journal));
  return folder;
}

/** Applies a migrations folder to a database, as the migrator does: one transaction. */
async function migrateWith(folder: string, url: string = OLD_URL): Promise<void> {
  const { db, close } = createDb(url);
  try {
    await migrate(db, { migrationsFolder: folder });
  } finally {
    await close();
  }
}

/** The error migration 0017 stops with, or null when it applies. */
async function migrationFailure(url: string): Promise<unknown> {
  return migrateWith(MIGRATIONS, url).then(
    () => null,
    (error: unknown) => error,
  );
}

/** Runs the script as an operator does, through tsx, against a database. */
async function runKeepOneOn(
  url: string,
  ...args: string[]
): Promise<{ code: number; stdout: string; stderr: string }> {
  const options = {
    cwd: API_ROOT,
    env: { ...process.env, DATABASE_URL_MIGRATIONS: url },
    timeout: 60_000,
  };
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ["--import", "tsx", SCRIPT, ...args],
      options,
    );
    return { code: 0, stdout: withoutDotenv(stdout), stderr };
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string };
    return {
      code: failed.code ?? -1,
      stdout: withoutDotenv(failed.stdout ?? ""),
      stderr: failed.stderr ?? "",
    };
  }
}

/** The script's own output: dotenv announces the file it loaded, with a tip that changes. */
function withoutDotenv(stdout: string): string {
  return stdout.replace(/^◇ injected env .*\r?\n/gm, "");
}

/** Runs the script against the first suite database. */
function runKeepOne(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return runKeepOneOn(OLD_URL, ...args);
}

/** One count, read as the owner. */
async function countIn(url: string, query: ReturnType<typeof sql>): Promise<number> {
  const { db, close } = createDb(url);
  try {
    const [row] = await db.execute<{ n: number }>(query);
    return row?.n ?? -1;
  } finally {
    await close();
  }
}

function count(query: ReturnType<typeof sql>): Promise<number> {
  return countIn(OLD_URL, query);
}

/** Runs statements on the first suite database, as its owner. */
async function execute(...statements: Array<ReturnType<typeof sql>>): Promise<void> {
  const { db, close } = createDb(OLD_URL);
  try {
    for (const statement of statements) await db.execute(statement);
  } finally {
    await close();
  }
}

const TABLES = [
  "organization",
  "member",
  "workspace_repos",
  "wiki_revisions",
  "chat_sessions",
  "chat_messages",
  "notifications",
  "generation_runs",
  "github_installations",
  "org_llm_configs",
] as const;

/** How many rows each table holds: what the script must leave as it was when it refuses. */
async function rowCounts(): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const table of TABLES) {
    counts[table] = await count(sql`SELECT count(*)::int AS n FROM ${sql.identifier(table)}`);
  }
  return counts;
}

/** The database line the script prints: host:port/name, without the credentials. */
function databaseLine(url: string): string {
  const parsed = new URL(url);
  return `keep-one: database ${parsed.hostname}:${parsed.port || "5432"}${parsed.pathname}\n`;
}

/** Every member's stored role, by account. */
async function rolesIn(url: string): Promise<Array<{ user_id: string; role: string }>> {
  const { db, close } = createDb(url);
  try {
    const rows = await db.execute<{ user_id: string; role: string }>(
      sql`SELECT user_id, role FROM member ORDER BY user_id`,
    );
    return rows.map((row) => ({ ...row }));
  } finally {
    await close();
  }
}

/** Creates a database of its own, migrated to 0016. */
async function buildOldDatabase(name: string, url: string): Promise<void> {
  await owner.execute(sql`DROP DATABASE IF EXISTS ${sql.identifier(name)} WITH (FORCE)`);
  await createTestDatabase(url);
  await grantAppUser(url);
  await migrateWith(before0017, url);
}

/** The local shape, in the tables as migration 0016 leaves them, written as their owner. */
async function seed(): Promise<void> {
  const { db, close } = createDb(OLD_URL);
  try {
    await db.execute(sql`
      INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES
        ('user_ada', 'Ada', 'ada@example.test', false, now(), now()),
        ('user_babbage', 'Charles', 'charles@example.test', false, now(), now()),
        ('user_dora', 'Dora', 'dora@example.test', false, now(), now()),
        ('user_eve', 'Eve', 'eve@example.test', false, now(), now()),
        ('user_finn', 'Finn', 'finn@example.test', false, now(), now()),
        ('user_gina', 'Gina', 'gina@example.test', false, now(), now())
    `);
    await db.execute(sql`
      INSERT INTO organization (id, name, slug, created_at) VALUES
        ('org_acme', 'Acme', 'acme', now()),
        ('org_qa_a', 'QA Org A', 'qa-org-a', now()),
        ('org_qa_b', 'QA Org B', 'qa-org-b', now()),
        ('org_team', 'Team', 'team', now()),
        ('org_roles', 'Roles', 'roles', now()),
        ('org_engines', 'Engines', 'engines', now())
    `);
    await db.execute(sql`
      INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES
        ('m1', 'org_acme', 'user_ada', 'owner', now()),
        ('m2', 'org_qa_a', 'user_ada', 'owner', now()),
        ('m3', 'org_qa_b', 'user_ada', 'owner', now()),
        ('m4', 'org_team', 'user_ada', 'member', now()),
        ('m5', 'org_team', 'user_babbage', 'owner,admin', now()),
        ('m6', 'org_roles', 'user_dora', 'member', now()),
        ('m7', 'org_roles', 'user_eve', 'member,admin', now()),
        ('m8', 'org_roles', 'user_finn', ' admin ', now()),
        ('m9', 'org_roles', 'user_gina', 'owner', now()),
        ('m10', 'org_engines', 'user_babbage', 'owner', now())
    `);
    // Repositories in each Workspace: Acme 3, org_qa_a 3, org_qa_b 2, Team 1.
    await db.execute(sql`
      INSERT INTO repos (github_id, full_name, visibility, default_branch)
      SELECT org || ':' || n, 'acme/' || org || '-' || n, 'public', 'main'
      FROM (VALUES ('org_acme', 3), ('org_qa_a', 3), ('org_qa_b', 2), ('org_team', 1)) AS w(org, k),
        generate_series(1, k) n
    `);
    await db.execute(sql`
      INSERT INTO workspace_repos (org_id, repo_id, added_by)
      SELECT split_part(github_id, ':', 1), id, 'user_ada' FROM repos
    `);
    await db.execute(sql`
      INSERT INTO wiki_revisions (repo_id, commit_sha, generator_version, status)
      SELECT id, repeat('a', 40), 'keep-one', 'published' FROM repos
    `);
    // Chats: Acme 2 and org_qa_a 7 of Ada's; in Team, 2 of Ada's and 1 of Charles's.
    await db.execute(sql`
      INSERT INTO chat_sessions (org_id, repo_id, revision_id, user_id, title)
      SELECT w.org_id, w.repo_id, r.id, c.user_id, 'Why?'
      FROM (VALUES ('org_acme', 'user_ada', 2), ('org_qa_a', 'user_ada', 7),
          ('org_team', 'user_ada', 2), ('org_team', 'user_babbage', 1)) AS c(org, user_id, k),
        generate_series(1, k) n,
        LATERAL (SELECT * FROM workspace_repos WHERE org_id = c.org LIMIT 1) w
        JOIN wiki_revisions r ON r.repo_id = w.repo_id
    `);
    await db.execute(sql`
      INSERT INTO chat_messages (session_id, org_id, role, parts)
      SELECT id, org_id, 'user', '[]'::jsonb FROM chat_sessions
    `);
    await db.execute(sql`
      INSERT INTO github_installations (org_id, installation_id, account_login)
      VALUES ('org_qa_a', '4242', 'qa-org-a')
    `);
    await db.execute(sql`
      INSERT INTO generation_runs
        (org_id, repo_id, trigger, triggered_by, workflow_id, status, finished_at)
      SELECT 'org_qa_a', w.repo_id, 'add', 'user_ada', 'run-' || n, 'succeeded', now()
      FROM generate_series(1, 9) n,
        LATERAL (SELECT repo_id FROM workspace_repos WHERE org_id = 'org_qa_a' LIMIT 1) w
    `);
    await db.execute(sql`
      INSERT INTO notifications (org_id, user_id, type, payload) VALUES
        ('org_team', 'user_ada', 'generation.succeeded', '{}'::jsonb),
        ('org_acme', 'user_ada', 'generation.succeeded', '{}'::jsonb)
    `);
    // Acme holds one of everything else a deletion takes: a private wiki, an LLM Configuration,
    // a GitHub App link, and a run still `running` that the run timeout has ended (13 hours old).
    await db.execute(sql`
      INSERT INTO wiki_revisions (repo_id, org_id, commit_sha, generator_version, status)
      SELECT repo_id, 'org_acme', repeat('b', 40), 'keep-one', 'published'
      FROM workspace_repos WHERE org_id = 'org_acme' LIMIT 1
    `);
    await db.execute(sql`
      INSERT INTO org_llm_configs (org_id, provider, model, encrypted_api_key)
      VALUES ('org_acme', 'openrouter', 'test/model', 'not-a-real-key')
    `);
    await db.execute(sql`
      INSERT INTO github_installations (org_id, installation_id, account_login)
      VALUES ('org_acme', '4343', 'acme-gh')
    `);
    await db.execute(sql`
      INSERT INTO generation_runs (org_id, repo_id, trigger, triggered_by, workflow_id, status,
        created_at)
      SELECT 'org_acme', repo_id, 'add', 'user_ada', 'stale-run', 'running',
        now() - interval '13 hours'
      FROM workspace_repos WHERE org_id = 'org_acme' LIMIT 1
    `);
  } finally {
    await close();
  }
}

beforeAll(async () => {
  ({ db: owner, close: closeOwner } = createDb(OWNER_URL));
  before0017 = migrationsBefore0017();
  await buildOldDatabase(OLD_DB, OLD_URL);
  await buildOldDatabase(ROLES_DB, ROLES_URL);
  await buildOldDatabase(TWICE_DB, TWICE_URL);
  await seed();
}, 180_000);

afterAll(async () => {
  rmSync(before0017, { recursive: true, force: true });
  await owner.execute(sql`DROP DATABASE IF EXISTS ${sql.identifier(OLD_DB)} WITH (FORCE)`);
  await owner.execute(sql`DROP DATABASE IF EXISTS ${sql.identifier(ROLES_DB)} WITH (FORCE)`);
  await owner.execute(sql`DROP DATABASE IF EXISTS ${sql.identifier(TWICE_DB)} WITH (FORCE)`);
  await closeOwner();
});

describe("scripts/keep-one-organization.ts, before migration 0017", () => {
  it("leaves migration 0017 refusing to run while an account belongs to several Organizations", async () => {
    const failure = await migrationFailure(OLD_URL);
    // The migrator's error quotes the statement; the database's reason is its cause.
    const reason = (failure as { cause?: Error } | null)?.cause?.message;
    expect(reason).toContain("An account belongs to several Organizations");
    expect(reason).toContain("pnpm --filter @clavis/api-service org:keep-one");
    // The migrator's one transaction rolled back: 0016 is still the last one applied.
    expect(await count(sql`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`)).toBe(17);
  });

  it("asks each account in several Organizations for its choice, and changes nothing", async () => {
    const before = await rowCounts();

    const none = await runKeepOne();
    expect(none.code).toBe(1);
    expect(none.stderr).toBe(
      "keep-one: Ada (user_ada) belongs to Acme (org_acme), QA Org A (org_qa_a), QA Org B " +
        "(org_qa_b), Team (org_team): name the one it keeps with --keep user_ada=<orgId>.\n" +
        "keep-one: Charles (user_babbage) belongs to Engines (org_engines), Team (org_team): " +
        "name the one it keeps with --keep user_babbage=<orgId>.\n" +
        "keep-one: nothing changed.\n",
    );

    // One account's choice is not enough: every such account names its own.
    const one = await runKeepOne("--keep", "user_ada=org_qa_a", "--apply");
    expect(one.code).toBe(1);
    expect(one.stderr).toContain("Charles (user_babbage) belongs to Engines (org_engines)");
    expect(one.stderr).not.toContain("Ada (user_ada) belongs to");

    const theirs = await runKeepOne(
      "--keep",
      "user_ada=org_engines",
      "--keep",
      "user_babbage=org_team",
    );
    expect(theirs.code).toBe(1);
    expect(theirs.stderr).toContain(
      "keep-one: --keep user_ada=org_engines: Ada (user_ada) does not belong to org_engines; " +
        "it belongs to Acme (org_acme), QA Org A (org_qa_a), QA Org B (org_qa_b), Team " +
        "(org_team).\n",
    );

    const stranger = await runKeepOne(
      "--keep",
      "user_ada=org_qa_a",
      "--keep",
      "user_babbage=org_team",
      "--keep",
      "user_dora=org_roles",
      "--apply",
    );
    expect(stranger.code).toBe(1);
    expect(stranger.stderr).toContain(
      "keep-one: --keep user_dora=org_roles: user_dora is not an account that belongs to " +
        "several Organizations.\n",
    );

    // The global form, and two choices for one account, are refused before anything is read.
    const global = await runKeepOne("--keep", "org_qa_a");
    expect(global.code).toBe(1);
    expect(global.stdout).toBe("");
    expect(global.stderr).toContain(
      "keep-one: --keep org_qa_a: expected <userId>=<orgId>, as in --keep user_1=org_1.\n" +
        "usage: pnpm --filter @clavis/api-service org:keep-one",
    );
    const twice = await runKeepOne("--keep", "user_ada=org_qa_a", "--keep", "user_ada=org_acme");
    expect(twice.code).toBe(1);
    expect(twice.stderr).toContain(
      "keep-one: --keep names user_ada twice (org_qa_a and org_acme): an account keeps one " +
        "Organization.\n",
    );

    expect(await rowCounts()).toEqual(before);
    // Six runs of the script, each a process of its own.
  }, 120_000);

  it("refuses to delete an Organization with a Generation running within the run timeout", async () => {
    await execute(sql`
      INSERT INTO generation_runs (org_id, repo_id, trigger, triggered_by, workflow_id, status,
        created_at)
      SELECT 'org_qa_b', repo_id, 'add', 'user_ada', 'fresh-run', 'running',
        date_trunc('second', now()) - interval '1 hour'
      FROM workspace_repos WHERE org_id = 'org_qa_b' LIMIT 1
    `);
    const { db, close } = createDb(OLD_URL);
    let started: string;
    try {
      const [row] = await db.execute<{ started: string }>(sql`
        SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS".000Z"') AS started
        FROM generation_runs WHERE workflow_id = 'fresh-run'
      `);
      started = row!.started;
    } finally {
      await close();
    }
    const before = await rowCounts();

    const result = await runKeepOne(
      "--keep",
      "user_ada=org_qa_a",
      "--keep",
      "user_babbage=org_team",
      "--apply",
    );

    expect(result.code).toBe(1);
    // Acme's run is `running` too, but 13 hours old: the run timeout has ended it.
    expect(result.stderr).toBe(
      `keep-one: QA Org B (org_qa_b) has a Generation running since ${started}: start the ` +
        "worker, let it end, then stop the services and run this again.\n" +
        "keep-one: nothing changed.\n",
    );
    expect(await rowCounts()).toEqual(before);
    await execute(sql`DELETE FROM generation_runs WHERE workflow_id = 'fresh-run'`);
  });

  it("says what each account keeps and exactly what goes, in a dry run that changes nothing", async () => {
    const before = await rowCounts();

    const result = await runKeepOne(
      "--keep",
      "user_ada=org_qa_a",
      "--keep",
      "user_babbage=org_team",
    );

    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    // Charles stays Team's admin: nobody is promoted. Acme's stale run does not block its deletion.
    expect(result.stdout).toBe(
      databaseLine(OLD_URL) +
        [
          "Ada (user_ada) keeps QA Org A (org_qa_a)",
          "Ada (user_ada) deletes Acme (org_acme), of which it is the last member, with:",
          "  3 Workspace entries (the repositories and their public wikis stay)",
          "  1 private wiki",
          "  2 chats",
          "  its LLM Configuration",
          "  1 GitHub App link: acme-gh",
          "  1 Generation run",
          "  1 notification",
          "  Ada's membership and the Organization's invitations, by cascade",
          "Ada (user_ada) deletes QA Org B (org_qa_b), of which it is the last member, with:",
          "  2 Workspace entries (the repositories and their public wikis stay)",
          "  0 private wikis",
          "  0 chats",
          "  no LLM Configuration",
          "  no GitHub App link",
          "  0 Generation runs",
          "  0 notifications",
          "  Ada's membership and the Organization's invitations, by cascade",
          "Ada (user_ada) leaves Team (org_team): its 2 chats and 1 notification there are " +
            "deleted; Team keeps its repositories and the other members' chats",
          "Charles (user_babbage) keeps Team (org_team)",
          "Charles (user_babbage) deletes Engines (org_engines), of which it is the last member, " +
            "with:",
          "  0 Workspace entries (the repositories and their public wikis stay)",
          "  0 private wikis",
          "  0 chats",
          "  no LLM Configuration",
          "  no GitHub App link",
          "  0 Generation runs",
          "  0 notifications",
          "  Charles's membership and the Organization's invitations, by cascade",
          "a dry run, nothing changed (it would be: 3 Organizations deleted, 1 membership " +
            "ended). Run it again with --apply to do it.",
        ]
          .map((line) => `keep-one: ${line}\n`)
          .join(""),
    );
    expect(result.stdout).not.toContain("@");
    expect(await rowCounts()).toEqual(before);
  });

  it("fails after its lock timeout, changing nothing, while another connection holds a lock", async () => {
    const before = await rowCounts();
    const { db, close } = createDb(OLD_URL);
    let result: Awaited<ReturnType<typeof runKeepOne>>;
    try {
      // A service still running, in the middle of a write to the member table.
      result = await db.transaction(async (tx) => {
        await tx.execute(sql`LOCK TABLE member IN ROW EXCLUSIVE MODE`);
        return runKeepOne(
          "--keep",
          "user_ada=org_qa_a",
          "--keep",
          "user_babbage=org_team",
          "--apply",
        );
      });
    } finally {
      await close();
    }

    expect(result.code).toBe(1);
    expect(result.stdout).toBe(databaseLine(OLD_URL));
    expect(result.stderr).toBe(
      "keep-one: failed: canceling statement due to lock timeout. Nothing changed. Another " +
        "connection holds a lock on the tables: stop the services, then run this again.\n",
    );
    expect(await rowCounts()).toEqual(before);
  }, 60_000);

  it("applies all of it or nothing: a drop that fails rolls back the ones before it", async () => {
    // Ada's leaving Team, the third drop, fails, after Acme and org_qa_b are deleted.
    await execute(
      sql`CREATE FUNCTION keep_one_refuse() RETURNS trigger LANGUAGE plpgsql
        AS $$ BEGIN RAISE EXCEPTION 'refused by the test'; END $$`,
      sql`CREATE TRIGGER keep_one_refuse BEFORE DELETE ON member FOR EACH ROW
        WHEN (OLD.organization_id = 'org_team' AND OLD.user_id = 'user_ada')
        EXECUTE FUNCTION keep_one_refuse()`,
    );
    const before = await rowCounts();
    try {
      const result = await runKeepOne(
        "--keep",
        "user_ada=org_qa_a",
        "--keep",
        "user_babbage=org_team",
        "--apply",
      );

      expect(result.code).toBe(1);
      expect(result.stdout).toContain(
        "keep-one: Ada (user_ada) deletes Acme (org_acme), of which it is the last member",
      );
      expect(result.stdout).not.toContain("done");
      expect(result.stderr).toBe("keep-one: failed: refused by the test. Nothing changed.\n");
      expect(await rowCounts()).toEqual(before);
      expect(
        await count(sql`SELECT count(*)::int AS n FROM organization WHERE id = 'org_acme'`),
      ).toBe(1);
    } finally {
      await execute(
        sql`DROP TRIGGER keep_one_refuse ON member`,
        sql`DROP FUNCTION keep_one_refuse()`,
      );
    }
  });

  it("keeps each account's Organization, deletes the ones it alone held, leaves the others", async () => {
    const result = await runKeepOne(
      "--keep",
      "user_ada=org_qa_a",
      "--keep",
      "user_babbage=org_team",
      "--apply",
    );

    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    // What it applied is what it printed: the plan read under the lock, in the transaction.
    expect(result.stdout).toContain(
      "keep-one: Ada (user_ada) leaves Team (org_team): its 2 chats and 1 notification there",
    );
    expect(result.stdout).toContain(
      "keep-one: done, in one transaction: 3 Organizations deleted, 1 membership ended; " +
        "migrate now.\n",
    );
    expect(
      await count(
        sql`SELECT count(*)::int AS n FROM organization
          WHERE id IN ('org_acme', 'org_qa_b', 'org_engines')`,
      ),
    ).toBe(0);
    for (const table of [
      "workspace_repos",
      "wiki_revisions",
      "chat_sessions",
      "chat_messages",
      "notifications",
      "generation_runs",
      "github_installations",
      "org_llm_configs",
    ]) {
      expect(
        await count(
          sql`SELECT count(*)::int AS n FROM ${sql.identifier(table)}
            WHERE org_id IN ('org_acme', 'org_qa_b', 'org_engines')`,
        ),
        table,
      ).toBe(0);
    }
    // org_qa_a is untouched; Team keeps Charles and his chat, and loses Ada's.
    expect(
      await count(sql`SELECT count(*)::int AS n FROM chat_sessions WHERE org_id = 'org_qa_a'`),
    ).toBe(7);
    expect(await count(sql`SELECT count(*)::int AS n FROM generation_runs`)).toBe(9);
    expect(await count(sql`SELECT count(*)::int AS n FROM github_installations`)).toBe(1);
    expect(
      await count(sql`SELECT count(*)::int AS n FROM chat_sessions WHERE org_id = 'org_team'`),
    ).toBe(1);
    expect(await count(sql`SELECT count(*)::int AS n FROM notifications`)).toBe(0);
    expect(
      await count(
        sql`SELECT count(*)::int AS n FROM member WHERE user_id IN ('user_ada', 'user_babbage')`,
      ),
    ).toBe(2);
    // Public wikis and the repositories themselves stay; Acme's private wiki goes.
    expect(await count(sql`SELECT count(*)::int AS n FROM repos`)).toBe(9);
    expect(await count(sql`SELECT count(*)::int AS n FROM wiki_revisions`)).toBe(9);
  });

  it("finds nothing to do once each account has one, after which migration 0017 applies", async () => {
    const again = await runKeepOne();
    expect(again.code).toBe(0);
    expect(again.stdout).toContain("no account belongs to several Organizations");

    await migrateWith(MIGRATIONS);
    // Each spelling of a role becomes admin when it names owner or admin, member otherwise.
    expect(await rolesIn(OLD_URL)).toEqual([
      { user_id: "user_ada", role: "admin" },
      { user_id: "user_babbage", role: "admin" },
      { user_id: "user_dora", role: "member" },
      { user_id: "user_eve", role: "admin" },
      { user_id: "user_finn", role: "admin" },
      { user_id: "user_gina", role: "admin" },
    ]);
  });
});

describe("an Organization left without an owner or admin, before migration 0017", () => {
  it("makes migration 0017 refuse, whatever else is in order", async () => {
    const { db, close } = createDb(ROLES_URL);
    try {
      await db.execute(sql`
        INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at)
        VALUES ('user_hal', 'Hal', 'hal@example.test', false, now(), now())
      `);
      await db.execute(sql`
        INSERT INTO organization (id, name, slug, created_at)
        VALUES ('org_headless', 'Headless', 'headless', now())
      `);
      await db.execute(sql`
        INSERT INTO member (id, organization_id, user_id, role, created_at)
        VALUES ('h1', 'org_headless', 'user_hal', 'member', now())
      `);
    } finally {
      await close();
    }

    const failure = await migrationFailure(ROLES_URL);
    expect((failure as { cause?: Error } | null)?.cause?.message).toBe(
      "An Organization has members but no admin. Make one of its members an owner or admin, then migrate again.",
    );
    expect(
      await countIn(ROLES_URL, sql`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`),
    ).toBe(17);

    // The script names it, though no account belongs to several Organizations.
    const result = await runKeepOneOn(ROLES_URL);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(
      databaseLine(ROLES_URL) +
        "keep-one: after this, Headless (org_headless) still has members but no owner or admin, " +
        "which migration 0017 refuses: make one of its members an owner or admin, then migrate.\n" +
        "keep-one: no account belongs to several Organizations; give each Organization named " +
        "above an owner or admin, then migrate.\n",
    );
  });

  it("is prevented by the script: the member who joined first takes the place of the account that leaves", async () => {
    const { db, close } = createDb(ROLES_URL);
    try {
      // Hal's Organization has an owner now; the case below is the one the script must handle.
      await db.execute(sql`UPDATE member SET role = 'owner' WHERE id = 'h1'`);
      await db.execute(sql`
        INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES
          ('user_ada', 'Ada', 'ada@example.test', false, now(), now()),
          ('user_babbage', 'Charles', 'charles@example.test', false, now(), now()),
          ('user_ida', 'Ida', 'ida@example.test', false, now(), now())
      `);
      await db.execute(sql`
        INSERT INTO organization (id, name, slug, created_at) VALUES
          ('org_team', 'Team', 'team', now()),
          ('org_other', 'Other', 'other', now())
      `);
      // Ada owns Team and Other; Charles joined Team after Ada, Ida after Charles.
      await db.execute(sql`
        INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES
          ('t1', 'org_team', 'user_ada', 'owner', now() - interval '3 days'),
          ('t2', 'org_team', 'user_ida', 'member', now() - interval '1 day'),
          ('t3', 'org_team', 'user_babbage', 'member', now() - interval '2 days'),
          ('o1', 'org_other', 'user_ada', 'owner', now())
      `);
    } finally {
      await close();
    }

    const dryRun = await runKeepOneOn(ROLES_URL, "--keep", "user_ada=org_other");
    expect(dryRun.stderr).toBe("");
    expect(dryRun.code).toBe(0);
    expect(dryRun.stdout).toContain(
      "keep-one: Ada (user_ada) leaves Team (org_team): its 0 chats and 0 notifications there " +
        "are deleted; Team keeps its repositories and the other members' chats; Charles " +
        "(user_babbage) becomes its owner\n",
    );
    expect(dryRun.stdout).not.toContain("after this");

    const applied = await runKeepOneOn(ROLES_URL, "--keep", "user_ada=org_other", "--apply");
    expect(applied.stderr).toBe("");
    expect(applied.code).toBe(0);
    expect(applied.stdout).toContain(
      "keep-one: done, in one transaction: 0 Organizations deleted, 1 membership ended, " +
        "1 member made owner; migrate now.\n",
    );
    expect(await rolesIn(ROLES_URL)).toEqual([
      { user_id: "user_ada", role: "owner" },
      { user_id: "user_babbage", role: "owner" },
      { user_id: "user_hal", role: "owner" },
      { user_id: "user_ida", role: "member" },
    ]);

    await migrateWith(MIGRATIONS, ROLES_URL);
    expect(await rolesIn(ROLES_URL)).toEqual([
      { user_id: "user_ada", role: "admin" },
      { user_id: "user_babbage", role: "admin" },
      { user_id: "user_hal", role: "admin" },
      { user_id: "user_ida", role: "member" },
    ]);
  });
});

describe("an account named twice in one Organization, before migration 0017", () => {
  it("makes migration 0017 refuse with the script's command, and the script names the rows", async () => {
    const { db, close } = createDb(TWICE_URL);
    try {
      await db.execute(sql`
        INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at)
        VALUES ('user_ada', 'Ada', 'ada@example.test', false, now(), now())
      `);
      await db.execute(sql`
        INSERT INTO organization (id, name, slug, created_at)
        VALUES ('org_acme', 'Acme', 'acme', now())
      `);
      await db.execute(sql`
        INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES
          ('d1', 'org_acme', 'user_ada', 'owner', now()),
          ('d2', 'org_acme', 'user_ada', 'member', now())
      `);
    } finally {
      await close();
    }

    const failure = await migrationFailure(TWICE_URL);
    const reason = (failure as { cause?: Error } | null)?.cause?.message;
    expect(reason).toContain("An account belongs to several Organizations");
    expect(reason).toContain("pnpm --filter @clavis/api-service org:keep-one");
    expect(
      await countIn(TWICE_URL, sql`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`),
    ).toBe(17);

    const result = await runKeepOneOn(TWICE_URL);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      "keep-one: Ada (user_ada) has 2 membership rows in Acme (org_acme) (member ids d1, d2): " +
        "delete all but one of them, then run this again.\n",
    );
  });
});
