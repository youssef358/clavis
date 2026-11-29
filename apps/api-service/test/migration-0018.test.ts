import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { readMigrationFiles, type MigrationMeta } from "drizzle-orm/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Db } from "../src/db/client.js";
import { derivedTestDatabaseName, testDatabase, withDatabase } from "./helpers/test-db-name.js";

// The migration that records who pays for each revision and answer fills the rows written
// before it: a public revision was always paid for by Clavis's key and a private one by its
// Organization's, and an answer by whoever paid for its session's revision. Applied here to a
// database of this suite's own, migrated up to the migration before it and holding such rows.

const MIGRATIONS_FOLDER = fileURLToPath(new URL("../drizzle", import.meta.url));
const TAG = "0018_key_source_and_spend_indexes";

const journal = JSON.parse(
  readFileSync(new URL("../drizzle/meta/_journal.json", import.meta.url), "utf8"),
) as { entries: Array<{ idx: number; tag: string }> };
const MIGRATIONS: MigrationMeta[] = readMigrationFiles({ migrationsFolder: MIGRATIONS_FOLDER });
const AT = journal.entries.findIndex((entry) => entry.tag === TAG);

const { name: TEST_DB, ownerUrl: OWNER_URL } = testDatabase();
/** Derived from the worktree's test database, so it is never another worktree's. */
const DB_NAME = derivedTestDatabaseName(TEST_DB, "key_source");
const DB_URL = withDatabase(OWNER_URL, DB_NAME);

const ORG = "org_backfill";
const USER = "user_backfill";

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

/** Inserts a repository, a published revision of it and a session on that revision. */
async function sessionOnRevision(
  githubId: string,
  revisionOrgId: string | null,
): Promise<{ revisionId: string; sessionId: string }> {
  const repoId = await only<string>(
    sql`INSERT INTO repos (github_id, full_name, visibility, default_branch)
        VALUES (${githubId}, ${`acme/${githubId}`}, ${revisionOrgId === null ? "public" : "private"}, 'main')
        RETURNING id`,
    "id",
  );
  const revisionId = await only<string>(
    sql`INSERT INTO wiki_revisions (repo_id, org_id, commit_sha, generator_version, status, token_usage)
        VALUES (${repoId}, ${revisionOrgId}, ${"a".repeat(40)}, 'backfill', 'published',
          '{"inputTokens": 10, "outputTokens": 2}'::jsonb)
        RETURNING id`,
    "id",
  );
  const sessionId = await only<string>(
    sql`INSERT INTO chat_sessions (org_id, repo_id, revision_id, user_id)
        VALUES (${ORG}, ${repoId}, ${revisionId}, ${USER})
        RETURNING id`,
    "id",
  );
  await owner.execute(sql`
    INSERT INTO chat_messages (session_id, org_id, role, parts, created_at)
    VALUES
      (${sessionId}, ${ORG}, 'user', '[]'::jsonb, now() - interval '1 minute'),
      (${sessionId}, ${ORG}, 'assistant', '[]'::jsonb, now())
  `);
  return { revisionId, sessionId };
}

/** The key source of each message of a session, question first. */
async function keySourcesOf(sessionId: string): Promise<Array<{ role: string; key: unknown }>> {
  const rows = await owner.execute<{ role: string; key_source: unknown }>(sql`
    SELECT role, key_source FROM chat_messages WHERE session_id = ${sessionId} ORDER BY created_at
  `);
  return rows.map((row) => ({ role: row.role, key: row.key_source }));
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
  it("records Clavis's key on public revisions and their answers, the Organization's on private ones", async () => {
    const onPublic = await sessionOnRevision("backfill-public", null);
    const onPrivate = await sessionOnRevision("backfill-private", ORG);

    await apply(owner, MIGRATIONS[AT]!);

    const revisions = await owner.execute<{ id: string; key_source: unknown }>(sql`
      SELECT id, key_source FROM wiki_revisions
    `);
    expect(new Map(revisions.map((row) => [row.id, row.key_source]))).toEqual(
      new Map([
        [onPublic.revisionId, "platform"],
        [onPrivate.revisionId, "org"],
      ]),
    );
    // A question has no payer: only answers call a model.
    expect(await keySourcesOf(onPublic.sessionId)).toEqual([
      { role: "user", key: null },
      { role: "assistant", key: "platform" },
    ]);
    expect(await keySourcesOf(onPrivate.sessionId)).toEqual([
      { role: "user", key: null },
      { role: "assistant", key: "org" },
    ]);
  });

  it("accepts only platform or org as a payer", async () => {
    const refused = owner.execute(sql`UPDATE wiki_revisions SET key_source = 'someone'`);
    await expect(refused).rejects.toMatchObject({
      cause: expect.objectContaining({
        constraint_name: "wiki_revisions_key_source_ck",
      }) as unknown,
    });
    const refusedAnswer = owner.execute(sql`UPDATE chat_messages SET key_source = 'someone'`);
    await expect(refusedAnswer).rejects.toMatchObject({
      cause: expect.objectContaining({ constraint_name: "chat_messages_key_source_ck" }) as unknown,
    });
  });

  it("adds the partial indexes the spend sums read", async () => {
    const indexes = await owner.execute<{ indexname: string; indexdef: string }>(sql`
      SELECT indexname, indexdef FROM pg_indexes
      WHERE indexname IN (
        'wiki_revisions_public_created_idx',
        'wiki_revisions_org_platform_created_idx',
        'chat_messages_org_platform_answers_idx'
      )
      ORDER BY indexname
    `);
    expect(indexes.map((index) => index.indexname)).toEqual([
      "chat_messages_org_platform_answers_idx",
      "wiki_revisions_org_platform_created_idx",
      "wiki_revisions_public_created_idx",
    ]);
    const [answers, orgRevisions, publicRevisions] = indexes.map((index) => index.indexdef);
    expect(answers).toMatch(
      /\(org_id, created_at\) WHERE .*role = 'assistant'.*key_source = 'platform'/,
    );
    expect(orgRevisions).toMatch(
      /\(org_id, created_at\) WHERE .*key_source = 'platform'.*org_id IS NOT NULL/,
    );
    expect(publicRevisions).toMatch(/\(created_at\) WHERE .*org_id IS NULL/);
  });
});
