import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import {
  ORG_SCOPED_TABLES,
  deleteOrgRows,
  listWorkspaceRepoIds,
  readOrgInventory,
} from "../src/auth/org-deletion.js";
import { dropMembership } from "../src/auth/organizations.js";
import { createDb, setOrgContext } from "../src/db/client.js";
import * as schema from "../src/db/schema.js";
import { countRecentPublicRuns, countRecentRuns, findActiveRun } from "../src/generation/runs.js";
import {
  orgPrivateWikiSpentMicros,
  orgQuestionSpentMicros,
  publicWikiSpentMicros,
} from "../src/llm/spend.js";
import { listNotifications, markAllNotificationsRead } from "../src/notifications/inbox.js";
import { listSharedChatSessions } from "../src/qa/sessions.js";
import { getGenerationStatus, listWorkspace } from "../src/repos/status.js";
import { listPublicWikis } from "../src/wiki/public-listing.js";
import { TEST_URL, resetTestDb, seedOrganizations } from "./helpers/test-db.js";

// The plans Postgres picks for the queries on generation_runs and notifications, read
// as app_user in an Organization's context, where the RLS policy's predicate is part
// of every plan. Each query is captured as the code sends it, then explained with its
// own parameters over enough rows that the planner prefers an index to a scan. The
// public listing's statements are explained the same way in the platform context.

const ORG = "org_plans_a";
const OTHER_ORGS = ["org_plans_b", "org_plans_c", "org_plans_d"];
/** A Workspace of WIDE_REPOS repositories: 20 seeded like the others, the rest with no run yet. */
const WIDE_ORG = "org_plans_wide";
const WIDE_REPOS = 3000;
const USER = "user_plans_0";

type Statement = { sql: string; params: unknown[] };

let statements: Statement[] = [];
const client = postgres(TEST_URL, { max: 4 });
/** app_user, as the API connects, recording every statement drizzle sends. */
const db = drizzle(client, {
  schema,
  logger: { logQuery: (query, params) => statements.push({ sql: query, params }) },
});

beforeAll(async () => {
  // test/global-setup.ts has migrated the test database; this file reads it through its own
  // recording client.
  await resetTestDb();
  await seedOrganizations([ORG, ...OTHER_ORGS, WIDE_ORG]);
  // As the migrations owner, past RLS: per Organization, 20 repositories in its
  // Workspace, 50 finished runs and one running run per repository, and 20
  // notifications per repository for each of 3 members, the newest of each unread.
  const owner = createDb(process.env.DATABASE_URL_TEST_MIGRATIONS!);
  try {
    await owner.db.execute(sql`
      INSERT INTO repos (github_id, full_name, visibility, default_branch)
      SELECT o.id || ':' || r, 'plans/' || o.id || '-' || r, 'public', 'main'
      FROM organization o, generate_series(1, 20) r
    `);
    await owner.db.execute(sql`
      INSERT INTO workspace_repos (org_id, repo_id, added_by)
      SELECT split_part(github_id, ':', 1), id, ${USER} FROM repos
    `);
    await owner.db.execute(sql`
      INSERT INTO generation_runs
        (org_id, repo_id, trigger, triggered_by, workflow_id, status, created_at, finished_at)
      SELECT w.org_id, w.repo_id, 'refresh', ${USER}, 'plans/' || gen_random_uuid(),
        (ARRAY['succeeded', 'failed', 'cache_hit'])[1 + n % 3],
        now() - (n || ' days')::interval, now() - (n || ' days')::interval + interval '5 minutes'
      FROM workspace_repos w, generate_series(1, 50) n
    `);
    await owner.db.execute(sql`
      INSERT INTO generation_runs (org_id, repo_id, trigger, triggered_by, workflow_id, status)
      SELECT org_id, repo_id, 'refresh', ${USER}, 'plans/' || gen_random_uuid(), 'running'
      FROM workspace_repos
    `);
    await owner.db.execute(sql`
      INSERT INTO notifications (org_id, user_id, type, payload, read_at, created_at)
      SELECT w.org_id, 'user_plans_' || m, 'generation.succeeded',
        jsonb_build_object('repoId', w.repo_id::text, 'repoFullName', 'plans/x',
          'revisionId', gen_random_uuid()::text, 'outcome', 'published', 'failure', NULL),
        CASE WHEN n = 1 THEN NULL ELSE now() END,
        now() - (n || ' hours')::interval
      FROM workspace_repos w, generate_series(0, 2) m, generate_series(1, 20) n
    `);
    await owner.db.execute(sql`
      INSERT INTO repos (github_id, full_name, visibility, default_branch)
      SELECT ${WIDE_ORG} || ':' || r, 'plans/' || ${WIDE_ORG} || '-' || r, 'public', 'main'
      FROM generate_series(21, ${WIDE_REPOS}) r
    `);
    await owner.db.execute(sql`
      INSERT INTO workspace_repos (org_id, repo_id, added_by)
      SELECT ${WIDE_ORG}, r.id, ${USER} FROM repos r
      WHERE split_part(r.github_id, ':', 1) = ${WIDE_ORG}
        AND NOT EXISTS (SELECT 1 FROM workspace_repos w WHERE w.repo_id = r.id)
    `);
    await owner.db.execute(sql`ANALYZE generation_runs, notifications, repos, workspace_repos`);
  } finally {
    await owner.close();
  }
});

afterAll(async () => {
  await client.end({ timeout: 5 });
});

/** The statements `fn` sends to `table`, set_config and the other tables left out. */
async function sent(table: string, fn: () => Promise<unknown>): Promise<Statement[]> {
  statements = [];
  await fn();
  return statements.filter(
    (statement) =>
      statement.sql.includes(`from "${table}"`) || statement.sql.startsWith(`update "${table}"`),
  );
}

/** The statement's plan, as app_user in `orgId`'s context (ORG's by default), set as withOrgContext sets it. */
async function planOf(statement: Statement, orgId = ORG): Promise<string> {
  const rows = await client.begin(async (tx) => {
    await tx`SELECT set_config('app.current_org_id', ${orgId}, true)`;
    return tx.unsafe(
      `EXPLAIN (COSTS OFF) ${statement.sql}`,
      statement.params as postgres.ParameterOrJSON<never>[],
    );
  });
  return rows.map((row) => String(row["QUERY PLAN"])).join("\n");
}

/** The planner's estimated cost of the statement, as app_user in `orgId`'s context. */
async function costOf(statement: Statement, orgId: string): Promise<number> {
  const rows = await client.begin(async (tx) => {
    await tx`SELECT set_config('app.current_org_id', ${orgId}, true)`;
    return tx.unsafe(
      `EXPLAIN (FORMAT JSON) ${statement.sql}`,
      statement.params as postgres.ParameterOrJSON<never>[],
    );
  });
  const [explained] = rows[0]!["QUERY PLAN"] as { Plan: { "Total Cost": number } }[];
  return explained!.Plan["Total Cost"];
}

/** A repository of ORG's Workspace. */
async function aRepo(): Promise<string> {
  const [row] = await client<
    { id: string }[]
  >`SELECT id FROM repos WHERE github_id = ${ORG + ":1"}`;
  return row!.id;
}

describe("the plans of the queries on generation_runs and notifications, as app_user under RLS", () => {
  it("reads the Workspace's runs and notices through their indexes", async () => {
    const [running, finished] = await sent("generation_runs", () => listWorkspace(db, ORG, USER));
    const [notices] = await sent("notifications", () => listWorkspace(db, ORG, USER));

    expect(await planOf(running!)).toContain("generation_runs_running_uq");
    expect(await planOf(finished!)).toContain(
      "Index Scan Backward using generation_runs_repo_finished_idx",
    );
    expect(await planOf(notices!)).toContain("notifications_member_created_idx");
  });

  it("reads one repository's status through the same indexes", async () => {
    const repoId = await aRepo();
    const target = { orgId: ORG, repoId, userId: USER };
    const [running, finished] = await sent("generation_runs", () =>
      getGenerationStatus(db, target),
    );
    const [notices] = await sent("notifications", () => getGenerationStatus(db, target));

    expect(await planOf(running!)).toContain("generation_runs_running_uq");
    expect(await planOf(finished!)).toContain(
      "Index Scan Backward using generation_runs_repo_finished_idx",
    );
    expect(await planOf(notices!)).toContain("notifications_member_created_idx");
  });

  it("reads the inbox newest first and counts the unread through their indexes", async () => {
    const inbox = { orgId: ORG, userId: USER };
    const first = await listNotifications(db, inbox, { limit: 10 });
    const [page, unread] = await sent("notifications", () =>
      listNotifications(db, inbox, { limit: 10, before: first.nextCursor }),
    );
    const [unreadPage] = await sent("notifications", () =>
      listNotifications(db, inbox, { unreadOnly: true, limit: 10 }),
    );
    const [markAll] = await sent("notifications", () =>
      markAllNotificationsRead(db, { orgId: ORG, userId: "user_plans_2" }),
    );

    expect(await planOf(page!)).toContain(
      "Index Scan Backward using notifications_member_created_idx",
    );
    expect(await planOf(unread!)).toContain("notifications_member_unread_idx");
    expect(await planOf(unreadPage!)).toContain("notifications_member_unread_idx");
    expect(await planOf(markAll!)).toContain("notifications_member_unread_idx");
  });

  it("keeps each query of a wide Workspace's list below the cost that turns on JIT", async () => {
    // Postgres JIT-compiles a statement whose estimated cost passes jit_above_cost, which takes
    // far longer than reading the list does. A read that loops once per repository passes it
    // as the Workspace grows; a read that costs the same however many repositories never does.
    const [setting] = await client<
      { cost: number }[]
    >`SELECT current_setting('jit_above_cost')::float8 AS cost`;
    statements = [];
    expect(await listWorkspace(db, WIDE_ORG, USER)).toHaveLength(WIDE_REPOS);
    const queries = statements.filter(
      (statement) => !statement.sql.startsWith("SELECT set_config"),
    );

    expect(queries.length).toBeGreaterThan(0);
    for (const query of queries) {
      expect(await costOf(query, WIDE_ORG), query.sql.slice(0, 200)).toBeLessThan(setting!.cost);
    }
  });

  it("keeps the quota count and the running-run lookup on the indexes they already had", async () => {
    const [quota] = await sent("generation_runs", () => countRecentRuns(db, ORG));
    const [active] = await sent("generation_runs", () => findActiveRun(db, ORG, "plans/none"));

    expect(await planOf(quota!)).toContain("generation_runs_org_created_idx");
    expect(await planOf(active!)).toContain("generation_runs_running_uq");
  });

  it("counts the public wikis of the last 24 hours from the quota's index", async () => {
    const [publicRuns] = await sent("generation_runs", () => countRecentPublicRuns(db, ORG));

    expect(await planOf(publicRuns!)).toContain("generation_runs_org_created_idx");
  });
});

/** The platform context, as withOrgContext sets it for an anonymous reader. */
const PLATFORM = "~platform";
/** Public repositories with a published public wiki of LISTED_PAGES pages each. */
const LISTED_WIKIS = 3000;
const LISTED_PAGES = 10;

describe("the plans of the public listing's queries, as app_user in the platform context", () => {
  beforeAll(async () => {
    // As the migrations owner, past RLS: LISTED_WIKIS public repositories outside every
    // Workspace, each with GitHub's words and a published public revision, a minute apart.
    const owner = createDb(process.env.DATABASE_URL_TEST_MIGRATIONS!);
    try {
      await owner.db.execute(sql`
        INSERT INTO repos (github_id, full_name, visibility, default_branch, description, language, stars)
        SELECT 'listing:' || n, 'listing/repo-' || n, 'public', 'main',
          'What repository ' || n || ' is for.', 'TypeScript', n
        FROM generate_series(1, ${LISTED_WIKIS}) n
      `);
      await owner.db.execute(sql`
        INSERT INTO wiki_revisions (repo_id, commit_sha, generator_version, status, finished_at)
        SELECT id, repeat('a', 40), 'plans', 'published',
          now() - (split_part(github_id, ':', 2) || ' minutes')::interval
        FROM repos WHERE github_id LIKE 'listing:%'
      `);
      await owner.db.execute(sql`
        UPDATE repos r SET published_revision_id = w.id
        FROM wiki_revisions w WHERE w.repo_id = r.id AND r.github_id LIKE 'listing:%'
      `);
      await owner.db.execute(sql`
        INSERT INTO wiki_pages (revision_id, slug, title, markdown, position)
        SELECT w.id, 'page-' || p, 'Page ' || p, '# Page', p
        FROM wiki_revisions w JOIN repos r ON r.id = w.repo_id, generate_series(0, ${LISTED_PAGES - 1}) p
        WHERE r.github_id LIKE 'listing:%'
      `);
      await owner.db.execute(sql`ANALYZE repos, wiki_revisions, wiki_pages`);
    } finally {
      await owner.close();
    }
  });

  it("keeps every query of a page below the cost that turns on JIT, searched or not", async () => {
    const [setting] = await client<
      { cost: number }[]
    >`SELECT current_setting('jit_above_cost')::float8 AS cost`;
    const first = await listPublicWikis(db);
    expect(first.total).toBe(LISTED_WIKIS);

    for (const options of [{}, { cursor: first.nextCursor }, { query: "repository 12 for" }]) {
      statements = [];
      expect((await listPublicWikis(db, options)).wikis.length).toBeGreaterThan(0);
      const queries = statements.filter(
        (statement) => !statement.sql.startsWith("SELECT set_config"),
      );
      expect(queries.length).toBeGreaterThan(0);
      for (const query of queries) {
        expect(await costOf(query, PLATFORM), query.sql.slice(0, 200)).toBeLessThan(setting!.cost);
      }
    }
  });

  it("counts the listed wikis' pages through wiki_pages_revision_slug_uq", async () => {
    const [counted] = await sent("wiki_pages", () => listPublicWikis(db));

    expect(await planOf(counted!, PLATFORM)).toContain("wiki_pages_revision_slug_uq");
  });
});

/** Marks a transaction to roll back once the statements it sent are recorded. */
class RolledBack extends Error {}

/**
 * The statements `fn` sends inside a transaction in `orgId`'s context, which is then rolled
 * back: a deletion's statements are recorded without deleting the rows the plans need.
 */
async function sentAndRolledBack(
  orgId: string,
  fn: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => Promise<unknown>,
): Promise<Statement[]> {
  statements = [];
  await db
    .transaction(async (tx) => {
      await setOrgContext(tx, orgId);
      await fn(tx);
      throw new RolledBack();
    })
    .catch((error: unknown) => {
      if (!(error instanceof RolledBack)) throw error;
    });
  return statements.filter((statement) => !statement.sql.startsWith("SELECT set_config"));
}

/**
 * The statement's plan with sequential scans, hash joins and merge joins turned off, as app_user
 * in `orgId`'s context: what is left shows whether its rows can be reached through indexes under
 * RLS. With the rows this file seeds, the planner rightly prefers reading every message; it turns
 * to the indexes as the table grows, which it can only do when RLS lets it use them.
 */
async function indexPlanOf(statement: Statement, orgId = ORG): Promise<string> {
  const rows = await client.begin(async (tx) => {
    await tx`SELECT set_config('app.current_org_id', ${orgId}, true)`;
    await tx`SET LOCAL enable_seqscan = off`;
    await tx`SET LOCAL enable_hashjoin = off`;
    await tx`SET LOCAL enable_mergejoin = off`;
    return tx.unsafe(
      `EXPLAIN (COSTS OFF) ${statement.sql}`,
      statement.params as postgres.ParameterOrJSON<never>[],
    );
  });
  return rows.map((row) => String(row["QUERY PLAN"])).join("\n");
}

/** The statement among `statements` that deletes from `table`. */
function deleting(statements: Statement[], table: string): Statement {
  const found = statements.find((statement) => statement.sql.startsWith(`delete from "${table}"`));
  if (!found) throw new Error(`no delete from ${table} was sent`);
  return found;
}

describe("the plans of leaving and deleting an Organization, as app_user under RLS", () => {
  beforeAll(async () => {
    // As the migrations owner, past RLS: five chats of each of 3 members per repository of every
    // Organization but the wide one, every fifth shared, each with four messages.
    const owner = createDb(process.env.DATABASE_URL_TEST_MIGRATIONS!);
    try {
      const [revision] = await owner.db.execute<{ id: string }>(sql`
        INSERT INTO wiki_revisions (repo_id, commit_sha, generator_version, status)
        SELECT id, repeat('c', 40), 'plans-chat', 'published' FROM repos
        WHERE github_id = ${`${ORG}:1`}
        RETURNING id
      `);
      await owner.db.execute(sql`
        INSERT INTO chat_sessions (org_id, repo_id, revision_id, user_id, title, shared_at)
        SELECT w.org_id, w.repo_id, ${revision!.id}, 'user_plans_' || m, 'Why?',
          CASE WHEN n % 5 = 0 THEN now() ELSE NULL END
        FROM workspace_repos w, generate_series(0, 2) m,
          generate_series(1, CASE WHEN w.org_id = ${ORG} THEN 5 ELSE 50 END) n
        WHERE w.org_id <> ${WIDE_ORG}
      `);
      await owner.db.execute(sql`
        INSERT INTO chat_messages (session_id, org_id, role, parts)
        SELECT s.id, s.org_id, CASE WHEN n % 2 = 1 THEN 'user' ELSE 'assistant' END, '[]'::jsonb
        FROM chat_sessions s, generate_series(1, 4) n
      `);
      await owner.db.execute(sql`ANALYZE chat_sessions, chat_messages`);
    } finally {
      await owner.close();
    }
  });

  it("takes a member's unshared chats and notifications out through their indexes", async () => {
    const sentStatements = await sentAndRolledBack(ORG, (tx) => dropMembership(tx, ORG, USER));
    const locking = sentStatements.find(
      (statement) =>
        statement.sql.startsWith('select "id" from "chat_sessions"') &&
        statement.sql.endsWith("for update"),
    );

    expect(await planOf(locking!)).toContain("chat_sessions_member_repo_idx");
    expect(await indexPlanOf(deleting(sentStatements, "chat_messages"))).toMatch(
      /chat_messages_session_created_idx[^]*Index Cond: \(session_id = ANY /,
    );
    expect(await planOf(deleting(sentStatements, "chat_sessions"))).toContain("chat_sessions_pkey");
    expect(await planOf(deleting(sentStatements, "notifications"))).toMatch(
      /notifications_member_(created|unread)_idx/,
    );
  });

  it("lists the chats others shared on a repository through chat_sessions_shared_repo_idx", async () => {
    const repoId = await aRepo();
    const target = { orgId: ORG, userId: "user_plans_0", repoId };
    // Two chats of the others are shared on the repository: the first page of one leaves a next.
    const first = await listSharedChatSessions(db, target, { limit: 1 });
    expect(first.nextCursor).not.toBeNull();
    const [page] = await sent("chat_sessions", () =>
      listSharedChatSessions(db, target, { limit: 1, cursor: first.nextCursor }),
    );

    expect(await planOf(page!)).toContain("chat_sessions_shared_repo_idx");
  });

  it("clears an Organization's tables through their indexes, each below the cost of JIT", async () => {
    const [setting] = await client<
      { cost: number }[]
    >`SELECT current_setting('jit_above_cost')::float8 AS cost`;
    const sentStatements = await sentAndRolledBack(ORG, (tx) => deleteOrgRows(tx, ORG));

    // The deletion clears every table ORG_SCOPED_TABLES names, in its order, then the
    // Organization's own row.
    expect(
      sentStatements
        .filter((statement) => statement.sql.startsWith("delete from "))
        .map((statement) => /^delete from "([^"]+)"/.exec(statement.sql)?.[1]),
    ).toEqual([...ORG_SCOPED_TABLES, "organization"]);
    expect(await indexPlanOf(deleting(sentStatements, "chat_messages"))).toMatch(
      /chat_messages_session_created_idx[^]*Index Cond: \(session_id = chat_sessions\.id\)/,
    );
    expect(await planOf(deleting(sentStatements, "chat_sessions"))).toContain(
      "chat_sessions_member_repo_idx",
    );
    expect(await planOf(deleting(sentStatements, "generation_runs"))).toContain(
      "generation_runs_org_created_idx",
    );
    expect(await planOf(deleting(sentStatements, "workspace_repos"))).toContain(
      "workspace_repos_org_repo_uq",
    );
    for (const statement of sentStatements) {
      expect(await costOf(statement, ORG), statement.sql.slice(0, 200)).toBeLessThan(setting!.cost);
    }
  });

  it("reads the inventory and the Workspace's repositories below the cost of JIT", async () => {
    const [setting] = await client<
      { cost: number }[]
    >`SELECT current_setting('jit_above_cost')::float8 AS cost`;
    statements = [];
    await readOrgInventory(db, ORG);
    await listWorkspaceRepoIds(db, ORG);
    const queries = statements.filter(
      (statement) => !statement.sql.startsWith("SELECT set_config"),
    );

    const [workspace] = queries.slice(-1);
    expect(workspace!.sql).toContain('from "workspace_repos"');
    expect(await planOf(workspace!)).toContain("workspace_repos_org_repo_uq");
    for (const query of queries) {
      expect(await costOf(query, ORG), query.sql.slice(0, 200)).toBeLessThan(setting!.cost);
    }
  });
});

/** The price the spend sums are read at; any price sends the same statements. */
const SPEND_PRICE = { inputUsdPerMtok: 0.22, outputUsdPerMtok: 0.88 };

describe("the plans of the spend sums on Clavis's key, as app_user", () => {
  beforeAll(async () => {
    // As the migrations owner, past RLS: a year of revisions and answers, a few of them in the
    // last 24 hours, as a Platform that has run for a while holds them. Per repository of every
    // Organization's Workspace but the wide one, 800 public revisions and 200 private ones of
    // its Organization, every other private one on Clavis's key; per Chat Session of ORG, 40
    // answers, every other one on Clavis's key. One row of each kind in 120 falls inside the
    // window; the public listing's revisions above are all inside it too.
    const owner = createDb(process.env.DATABASE_URL_TEST_MIGRATIONS!);
    try {
      await owner.db.execute(sql`
        INSERT INTO wiki_revisions
          (repo_id, org_id, commit_sha, generator_version, status, key_source, token_usage, created_at)
        SELECT w.repo_id, CASE WHEN n <= 800 THEN NULL ELSE w.org_id END,
          lpad(to_hex(n), 40, '0'), 'plans-spend', 'published',
          CASE WHEN n <= 800 OR n % 2 = 0 THEN 'platform' ELSE 'org' END,
          '{"inputTokens": 1000, "outputTokens": 100}'::jsonb,
          now() - CASE WHEN n % 120 = 0 THEN interval '1 hour'
            ELSE make_interval(days => 2 + n % 360) END
        FROM workspace_repos w, generate_series(1, 1000) n
        WHERE w.org_id <> ${WIDE_ORG}
      `);
      await owner.db.execute(sql`
        INSERT INTO chat_messages (session_id, org_id, role, parts, token_usage, key_source, created_at)
        SELECT s.id, s.org_id, 'assistant', '[]'::jsonb,
          '{"inputTokens": 50000, "outputTokens": 500}'::jsonb,
          CASE WHEN n % 2 = 0 THEN 'platform' ELSE 'org' END,
          now() - CASE WHEN n % 120 = 0 THEN interval '1 hour'
            ELSE make_interval(days => 2 + n % 360) END
        FROM chat_sessions s, generate_series(1, 40) n
        WHERE s.org_id = ${ORG}
      `);
      await owner.db.execute(sql`ANALYZE wiki_revisions, chat_messages`);
    } finally {
      await owner.close();
    }
  }, 120_000);

  it("sums the public wikis of the last 24 hours through wiki_revisions_public_created_idx", async () => {
    for (const budget of ["members", "schedule"] as const) {
      const [spent] = await sent("wiki_revisions", () =>
        publicWikiSpentMicros(db, SPEND_PRICE, budget),
      );

      expect(await planOf(spent!, PLATFORM)).toContain("wiki_revisions_public_created_idx");
    }
  });

  it("sums an Organization's private wikis on Clavis's key through its partial index", async () => {
    const [spent] = await sent("wiki_revisions", () =>
      orgPrivateWikiSpentMicros(db, ORG, SPEND_PRICE),
    );

    expect(await planOf(spent!)).toContain("wiki_revisions_org_platform_created_idx");
  });

  it("sums an Organization's answers on Clavis's key through its partial index", async () => {
    const [spent] = await sent("chat_messages", () => orgQuestionSpentMicros(db, ORG, SPEND_PRICE));

    expect(await planOf(spent!)).toContain("chat_messages_org_platform_answers_idx");
  });
});
