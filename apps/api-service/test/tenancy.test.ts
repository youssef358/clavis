import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { ORG_SCOPED_TABLES } from "../src/auth/org-deletion.js";
import { lockAccountMembership } from "../src/auth/organizations.js";
import { withOrgContext, type Db } from "../src/db/client.js";
import { member } from "../src/db/auth-schema.js";
import {
  generationRuns,
  repos,
  wikiPages,
  wikiRevisions,
  workspaceRepos,
} from "../src/db/schema.js";
import { createApp } from "../src/http/app.js";
import {
  addQuestion,
  countRecentQuestions,
  createChatSession,
  listChatMessages,
  listChatSessions,
  listSharedChatSessions,
  loadChatSession,
  loadReadableChatSession,
  shareChatSession,
  saveAnswer,
} from "../src/qa/sessions.js";
import { resetTestDb, seedOrganizations, seedUser, setupTestDb } from "./helpers/test-db.js";
import { insertRepo, publishWiki } from "./helpers/wiki-fixture.js";

const ORG_A = "org_a";
const ORG_B = "org_b";

/**
 * drizzle-orm wraps every failed query in a DrizzleQueryError whose own
 * `.message` is just "Failed query: <sql>" — the real Postgres error
 * (e.g. "new row violates row-level security policy...") lives on
 * `.cause`. Assert against that unwrapped message instead of the
 * top-level one.
 *
 * The `resolved` sentinel (rather than calling expect.fail() inside a
 * catch-all try/catch around the await) avoids a trap where a resolved
 * promise's expect.fail() call would itself be swallowed by the same
 * catch block, producing a confusing failure message that a loose
 * pattern like /reject/ could accidentally match.
 */
async function expectPgError(promise: Promise<unknown>, pattern: RegExp): Promise<void> {
  let resolved = false;
  try {
    await promise;
    resolved = true;
  } catch (err) {
    const cause = err instanceof Error && err.cause instanceof Error ? err.cause : err;
    const message = cause instanceof Error ? cause.message : String(cause);
    expect(message).toMatch(pattern);
  }
  if (resolved) {
    expect.fail("expected promise to reject, but it resolved successfully");
  }
}

let db: Db;
let close: () => Promise<void>;
let publicRepoId: string;
let privateRepoId: string;

beforeAll(async () => {
  ({ db, close } = setupTestDb());
  // Idempotency: the fixed-count assertions below (toHaveLength(1), etc.)
  // would fail on a second local run against leftover rows from the first.
  await resetTestDb();
  // Domain rows carry an org_id FK to organization.id, so the orgs the
  // assertions below use must exist before anything is inserted.
  await seedOrganizations([ORG_A, ORG_B]);

  // Non-superuser guard: superusers and role-bypassrls connections skip RLS
  // entirely, so if DATABASE_URL_TEST is accidentally pointed at the owner
  // role every assertion below would pass vacuously without RLS ever being
  // exercised. Fail fast with a clear message instead of a false green.
  const [superuserRow] = await db.execute<{ su: string }>(
    sql`select current_setting('is_superuser') as su`,
  );
  const [bypassRow] = await db.execute<{ rolbypassrls: boolean }>(
    sql`select rolbypassrls from pg_roles where rolname = current_user`,
  );
  const isSuperuser = superuserRow?.su;
  const bypassesRls = bypassRow?.rolbypassrls;
  if (isSuperuser !== "off" || bypassesRls !== false) {
    throw new Error(
      "tenancy suite must run RLS-bound: DATABASE_URL_TEST resolves to a role that bypasses " +
        `RLS (is_superuser=${String(isSuperuser)}, rolbypassrls=${String(bypassesRls)}). ` +
        "Point DATABASE_URL_TEST at app_user, never at the table owner.",
    );
  }

  // repos is global (no RLS) — seed without org context
  const seeded = await db
    .insert(repos)
    .values([
      {
        githubId: `pub-${randomUUID()}`,
        fullName: "acme/public-lib",
        visibility: "public",
        defaultBranch: "main",
      },
      {
        githubId: `prv-${randomUUID()}`,
        fullName: "acme/private-app",
        visibility: "private",
        defaultBranch: "main",
      },
    ])
    .returning({ id: repos.id });
  publicRepoId = seeded[0]!.id;
  privateRepoId = seeded[1]!.id;
});

afterAll(async () => {
  await close();
});

describe("strictly org-scoped tables (workspace_repos)", () => {
  it("org B cannot see org A's workspace entries", async () => {
    await withOrgContext(db, ORG_A, async (tx) => {
      await tx
        .insert(workspaceRepos)
        .values({ orgId: ORG_A, repoId: publicRepoId, addedBy: "user_a" });
    });
    const seenByB = await withOrgContext(db, ORG_B, (tx) => tx.select().from(workspaceRepos));
    expect(seenByB).toHaveLength(0);
    const seenByA = await withOrgContext(db, ORG_A, (tx) => tx.select().from(workspaceRepos));
    expect(seenByA).toHaveLength(1);
  });

  it("no-org (platform) context sees no org-scoped rows", async () => {
    const seen = await withOrgContext(db, null, (tx) => tx.select().from(workspaceRepos));
    expect(seen).toHaveLength(0);
  });

  it("WITH CHECK rejects inserting a row claiming another org", async () => {
    await expectPgError(
      withOrgContext(db, ORG_B, (tx) =>
        tx
          .insert(workspaceRepos)
          .values({ orgId: ORG_A, repoId: privateRepoId, addedBy: "user_b" }),
      ),
      /row-level security/,
    );
  });
});

describe("shared-or-tenant tables (wiki_revisions, wiki_pages)", () => {
  it("public revisions (org_id NULL) are visible from any context", async () => {
    await withOrgContext(db, null, async (tx) => {
      await tx.insert(wikiRevisions).values({
        repoId: publicRepoId,
        orgId: null,
        commitSha: "aaa111",
        generatorVersion: "v1",
      });
    });
    for (const ctx of [ORG_A, ORG_B, null]) {
      const seen = await withOrgContext(db, ctx, (tx) => tx.select().from(wikiRevisions));
      expect(seen.some((r) => r.commitSha === "aaa111")).toBe(true);
    }
  });

  it("org A's private revision (and its pages) are invisible to org B and to no-org", async () => {
    await withOrgContext(db, ORG_A, async (tx) => {
      const [rev] = await tx
        .insert(wikiRevisions)
        .values({
          repoId: privateRepoId,
          orgId: ORG_A,
          commitSha: "bbb222",
          generatorVersion: "v1",
        })
        .returning({ id: wikiRevisions.id });
      await tx.insert(wikiPages).values({
        revisionId: rev!.id,
        orgId: ORG_A,
        slug: "overview",
        title: "Overview",
        markdown: "# Secret",
      });
    });
    for (const ctx of [ORG_B, null]) {
      const revs = await withOrgContext(db, ctx, (tx) => tx.select().from(wikiRevisions));
      expect(revs.some((r) => r.commitSha === "bbb222")).toBe(false);
      const pages = await withOrgContext(db, ctx, (tx) => tx.select().from(wikiPages));
      expect(pages.some((p) => p.slug === "overview")).toBe(false);
    }
    const pagesA = await withOrgContext(db, ORG_A, (tx) => tx.select().from(wikiPages));
    expect(pagesA.some((p) => p.slug === "overview")).toBe(true);
  });

  // Order dependency: this test relies on the "aaa111" public revision
  // inserted by the "public revisions (org_id NULL) are visible from any
  // context" test earlier in this file. Do not reorder these two tests or
  // run this one in isolation (e.g. `vitest -t`) without the other.
  it("revision identity: duplicate public (repo, commit, generator version) is rejected", async () => {
    await expectPgError(
      withOrgContext(db, null, (tx) =>
        tx.insert(wikiRevisions).values({
          repoId: publicRepoId,
          orgId: null,
          commitSha: "aaa111",
          generatorVersion: "v1",
        }),
      ),
      /duplicate key/,
    );
  });

  it("same (repo, commit, generator version) IS allowed as distinct org-scoped private revisions", async () => {
    for (const org of [ORG_A, ORG_B]) {
      await withOrgContext(db, org, (tx) =>
        tx.insert(wikiRevisions).values({
          repoId: privateRepoId,
          orgId: org,
          commitSha: "ccc333",
          generatorVersion: "v1",
        }),
      );
    }
    const seenA = await withOrgContext(db, ORG_A, (tx) => tx.select().from(wikiRevisions));
    expect(seenA.filter((r) => r.commitSha === "ccc333")).toHaveLength(1);
  });
});

describe("hardening regressions", () => {
  let hardeningPublicRevisionId: string;
  let hardeningPrivateRevisionId: string;
  let extraWorkspaceRepoId: string;

  beforeAll(async () => {
    await withOrgContext(db, null, async (tx) => {
      const [rev] = await tx
        .insert(wikiRevisions)
        .values({ repoId: publicRepoId, orgId: null, commitSha: "eee555", generatorVersion: "v1" })
        .returning({ id: wikiRevisions.id });
      hardeningPublicRevisionId = rev!.id;
    });
    await withOrgContext(db, ORG_A, async (tx) => {
      const [rev] = await tx
        .insert(wikiRevisions)
        .values({
          repoId: privateRepoId,
          orgId: ORG_A,
          commitSha: "fff666",
          generatorVersion: "v1",
        })
        .returning({ id: wikiRevisions.id });
      hardeningPrivateRevisionId = rev!.id;
    });
    // repos is global (no RLS) — a fresh repo avoids colliding with the
    // workspace_repos_org_repo_uq unique index used by earlier describes.
    const [repo] = await db
      .insert(repos)
      .values({
        githubId: `hard-${randomUUID()}`,
        fullName: "acme/hardening-repo",
        visibility: "private",
        defaultBranch: "main",
      })
      .returning({ id: repos.id });
    extraWorkspaceRepoId = repo!.id;
  });

  it("mirror FK rejects a page claiming public visibility under a private revision (leak direction)", async () => {
    await expectPgError(
      withOrgContext(db, ORG_A, (tx) =>
        tx.insert(wikiPages).values({
          revisionId: hardeningPrivateRevisionId,
          orgId: null,
          slug: "leak-attempt",
          title: "Leak",
          markdown: "# x",
        }),
      ),
      /wiki_pages_revision_org_fk/,
    );
  });

  it("mirror FK rejects a page claiming org ownership under a public revision (availability direction)", async () => {
    await expectPgError(
      withOrgContext(db, ORG_A, (tx) =>
        tx.insert(wikiPages).values({
          revisionId: hardeningPublicRevisionId,
          orgId: ORG_A,
          slug: "claim-attempt",
          title: "Claim",
          markdown: "# x",
        }),
      ),
      /wiki_pages_revision_org_fk/,
    );
  });

  it("fails closed: a write to a shared table outside withOrgContext is rejected", async () => {
    await expectPgError(
      db.insert(wikiRevisions).values({
        repoId: publicRepoId,
        orgId: null,
        commitSha: "ddd444",
        generatorVersion: "v1",
      }),
      /row-level security/,
    );
  });

  // Order dependency: this test is only meaningful because earlier tests in
  // this file (e.g. "org B cannot see org A's workspace entries") already
  // inserted workspace_repos rows — an empty table would make a leak
  // indistinguishable from correct isolation. Do not reorder or run this
  // test in isolation.
  it("org context never leaks across pooled connections for plain (no-context) reads", async () => {
    for (let i = 0; i < 15; i++) {
      const seen = await db.select().from(workspaceRepos);
      expect(seen).toHaveLength(0);
    }
  });

  it("a rolled-back nested savepoint does not clear the outer org context", async () => {
    await withOrgContext(db, ORG_A, async (tx) => {
      await tx
        .insert(workspaceRepos)
        .values({ orgId: ORG_A, repoId: extraWorkspaceRepoId, addedBy: "user_a_savepoint" });

      await expect(
        tx.transaction(async () => {
          await Promise.resolve();
          throw new Error("boom");
        }),
      ).rejects.toThrow("boom");

      const seen = await tx
        .select()
        .from(workspaceRepos)
        .where(eq(workspaceRepos.repoId, extraWorkspaceRepoId));
      expect(seen).toHaveLength(1);
    });
  });

  it("withOrgContext rejects reserved org id sentinels", async () => {
    for (const bad of ["", "~platform", "~public"]) {
      await expect(withOrgContext(db, bad, () => Promise.resolve())).rejects.toThrow(
        /invalid orgId sentinel/,
      );
    }
  });

  it("RLS WITH CHECK rejects an empty-string org_id claim even from a valid context", async () => {
    await expectPgError(
      withOrgContext(db, ORG_A, (tx) =>
        tx
          .insert(workspaceRepos)
          .values({ orgId: "", repoId: extraWorkspaceRepoId, addedBy: "user_a" }),
      ),
      /row-level security/,
    );
  });
});

describe("UPDATE/DELETE cross-tenant isolation (workspace_repos)", () => {
  it("org B's UPDATE and DELETE against org A's row affect zero rows", async () => {
    // Self-contained: seeds its own repo/row so it doesn't depend on state
    // from earlier describes.
    const [repo] = await db
      .insert(repos)
      .values({
        githubId: `xt-upd-${randomUUID()}`,
        fullName: "acme/cross-tenant-update",
        visibility: "private",
        defaultBranch: "main",
      })
      .returning({ id: repos.id });
    const repoId = repo!.id;

    await withOrgContext(db, ORG_A, (tx) =>
      tx.insert(workspaceRepos).values({ orgId: ORG_A, repoId, addedBy: "user_a" }),
    );

    const updateResult = await withOrgContext(db, ORG_B, (tx) =>
      tx.update(workspaceRepos).set({ status: "broken" }).where(eq(workspaceRepos.repoId, repoId)),
    );
    expect(updateResult.count).toBe(0);

    const afterUpdate = await withOrgContext(db, ORG_A, (tx) =>
      tx.select().from(workspaceRepos).where(eq(workspaceRepos.repoId, repoId)),
    );
    expect(afterUpdate).toHaveLength(1);
    expect(afterUpdate[0]!.status).toBe("active");

    const deleteResult = await withOrgContext(db, ORG_B, (tx) =>
      tx.delete(workspaceRepos).where(eq(workspaceRepos.repoId, repoId)),
    );
    expect(deleteResult.count).toBe(0);

    const afterDelete = await withOrgContext(db, ORG_A, (tx) =>
      tx.select().from(workspaceRepos).where(eq(workspaceRepos.repoId, repoId)),
    );
    expect(afterDelete).toHaveLength(1);
  });

  it("UPDATE WITH CHECK rejects org A re-assigning its own row to another org", async () => {
    const [repo] = await db
      .insert(repos)
      .values({
        githubId: `xt-reassign-${randomUUID()}`,
        fullName: "acme/cross-tenant-reassign",
        visibility: "private",
        defaultBranch: "main",
      })
      .returning({ id: repos.id });
    const repoId = repo!.id;

    await withOrgContext(db, ORG_A, (tx) =>
      tx.insert(workspaceRepos).values({ orgId: ORG_A, repoId, addedBy: "user_a" }),
    );

    // Postgres applies WITH CHECK to the post-update row, so org A trying to
    // hand its own row to org B is rejected even though the pre-update row
    // is visible/owned in the current context.
    await expectPgError(
      withOrgContext(db, ORG_A, (tx) =>
        tx.update(workspaceRepos).set({ orgId: ORG_B }).where(eq(workspaceRepos.repoId, repoId)),
      ),
      /row-level security/,
    );
  });
});

describe("schema-level RLS guard", () => {
  it("every public table with an org_id column has RLS enabled, forced, and at least one policy", async () => {
    // Catches future tables shipping without RLS: any new org_id-bearing
    // table must show up here with rowsecurity + forcerowsecurity + a
    // policy, or this test fails. pg_class/pg_policies are catalog tables
    // readable by app_user.
    const rows = await db.execute<{
      relname: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
      policy_count: string;
    }>(sql`
      select c.relname,
             c.relrowsecurity,
             c.relforcerowsecurity,
             (select count(*) from pg_policies p where p.schemaname = 'public' and p.tablename = c.relname) as policy_count
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public'
        and c.relkind = 'r'
        and exists (
          select 1 from information_schema.columns col
          where col.table_schema = 'public' and col.table_name = c.relname and col.column_name = 'org_id'
        )
      order by c.relname
    `);

    const tableNames = rows.map((r) => r.relname);
    expect(tableNames).toEqual([
      "chat_messages",
      "chat_sessions",
      "generation_runs",
      "github_installations",
      "notifications",
      "org_llm_configs",
      "revision_artifacts",
      "wiki_pages",
      "wiki_revisions",
      "workspace_repos",
    ]);

    for (const row of rows) {
      expect(row.relrowsecurity, `${row.relname}.relrowsecurity`).toBe(true);
      expect(row.relforcerowsecurity, `${row.relname}.relforcerowsecurity`).toBe(true);
      expect(Number(row.policy_count), `${row.relname} policy count`).toBeGreaterThanOrEqual(1);
    }
  });
});

describe("org_id foreign keys", () => {
  it("rejects a workspace row for an organization that does not exist", async () => {
    // Either error is acceptable: RLS may refuse the write before the FK is
    // evaluated, and both mean the row was rejected.
    await expectPgError(
      withOrgContext(db, "org_ghost", (tx) =>
        tx.insert(workspaceRepos).values({
          orgId: "org_ghost",
          repoId: publicRepoId,
          addedBy: "user_x",
        }),
      ),
      /violates foreign key constraint|row-level security/,
    );
  });
});

describe("generation_runs (strictly org-scoped)", () => {
  let runRepoId: string;

  beforeAll(async () => {
    // repos is global (no RLS) — a fresh repo keeps these runs apart from
    // every earlier describe.
    const [repo] = await db
      .insert(repos)
      .values({
        githubId: `runs-${randomUUID()}`,
        fullName: "acme/generation-runs",
        visibility: "public",
        defaultBranch: "main",
      })
      .returning({ id: repos.id });
    runRepoId = repo!.id;
  });

  /** A run as preflight records it: workflowId is the execution id "<workflowId>/<runId>". */
  function newRun(orgId: string): typeof generationRuns.$inferInsert {
    return {
      orgId,
      repoId: runRepoId,
      trigger: "add",
      triggeredBy: "user_a",
      workflowId: `generate-wiki:${orgId}:${runRepoId}/${randomUUID()}`,
      status: "running",
    };
  }

  it("org B and the platform context cannot see org A's runs", async () => {
    const run = newRun(ORG_A);
    await withOrgContext(db, ORG_A, (tx) => tx.insert(generationRuns).values(run));

    const seenByB = await withOrgContext(db, ORG_B, (tx) => tx.select().from(generationRuns));
    expect(seenByB).toHaveLength(0);
    const seenByPlatform = await withOrgContext(db, null, (tx) => tx.select().from(generationRuns));
    expect(seenByPlatform).toHaveLength(0);
    const seenByA = await withOrgContext(db, ORG_A, (tx) => tx.select().from(generationRuns));
    expect(seenByA.map((r) => r.workflowId)).toContain(run.workflowId);
  });

  it("WITH CHECK rejects org B inserting a run that claims org A", async () => {
    await expectPgError(
      withOrgContext(db, ORG_B, (tx) => tx.insert(generationRuns).values(newRun(ORG_A))),
      /row-level security/,
    );
  });

  it("rejects a run claiming the platform sentinel as its org", async () => {
    // The platform context sets app.current_org_id to '~platform', so the
    // tenant_isolation policy alone would accept this row. The CHECK from
    // 0010 refuses it, and CHECKs run before the org_id foreign key, so the
    // error names the CHECK.
    await expectPgError(
      withOrgContext(db, null, (tx) => tx.insert(generationRuns).values(newRun("~platform"))),
      /generation_runs_org_id_platform_ck/,
    );
  });

  it("rejects a trigger or a status outside its CHECK", async () => {
    await expectPgError(
      withOrgContext(db, ORG_A, (tx) =>
        tx.insert(generationRuns).values({ ...newRun(ORG_A), trigger: sql`'push'` }),
      ),
      /generation_runs_trigger_ck/,
    );
    await expectPgError(
      withOrgContext(db, ORG_A, (tx) =>
        tx.insert(generationRuns).values({ ...newRun(ORG_A), status: sql`'queued'` }),
      ),
      /generation_runs_status_ck/,
    );
  });

  it("holds at most one running row per execution", async () => {
    const run = newRun(ORG_A);
    await withOrgContext(db, ORG_A, (tx) => tx.insert(generationRuns).values(run));

    await expectPgError(
      withOrgContext(db, ORG_A, (tx) => tx.insert(generationRuns).values(run)),
      /generation_runs_running_uq/,
    );

    // The form a retried start uses: the partial index is the conflict
    // arbiter, so the second insert writes nothing instead of failing.
    const retried = await withOrgContext(db, ORG_A, (tx) =>
      tx
        .insert(generationRuns)
        .values(run)
        .onConflictDoNothing({
          target: [generationRuns.orgId, generationRuns.workflowId],
          where: sql`${generationRuns.status} = 'running'`,
        })
        .returning({ id: generationRuns.id }),
    );
    expect(retried).toHaveLength(0);

    // Only running rows are held: once the run finishes, the execution id
    // no longer collides.
    await withOrgContext(db, ORG_A, (tx) =>
      tx
        .update(generationRuns)
        .set({ status: "succeeded", finishedAt: sql`now()` })
        .where(eq(generationRuns.workflowId, run.workflowId)),
    );
    await withOrgContext(db, ORG_A, (tx) => tx.insert(generationRuns).values(run));
  });

  it("an org's run may record a public revision: revision_id is a plain foreign key", async () => {
    // A cache hit or a public Generation leaves the org's run pointing at a
    // public revision (org_id NULL). An org_key composite foreign key, like
    // wiki_pages', would reject this row.
    const [revision] = await withOrgContext(db, null, (tx) =>
      tx
        .insert(wikiRevisions)
        .values({
          repoId: runRepoId,
          orgId: null,
          commitSha: "iii999",
          generatorVersion: "v1",
          status: "published",
        })
        .returning({ id: wikiRevisions.id }),
    );
    const revisionId = revision!.id;
    const run = { ...newRun(ORG_A), revisionId };
    await withOrgContext(db, ORG_A, (tx) => tx.insert(generationRuns).values(run));

    const [stored] = await withOrgContext(db, ORG_A, (tx) =>
      tx
        .select({ revisionId: generationRuns.revisionId })
        .from(generationRuns)
        .where(eq(generationRuns.workflowId, run.workflowId)),
    );
    expect(stored?.revisionId).toBe(revisionId);
  });
});

describe("wiki_revisions lease columns and statuses", () => {
  it("accepts the quarantined status and rejects one outside the CHECK", async () => {
    const [revision] = await withOrgContext(db, null, (tx) =>
      tx
        .insert(wikiRevisions)
        .values({
          repoId: publicRepoId,
          orgId: null,
          commitSha: "ggg777",
          generatorVersion: "v1",
          status: "published",
        })
        .returning({ id: wikiRevisions.id }),
    );
    const revisionId = revision!.id;

    const [quarantined] = await withOrgContext(db, null, (tx) =>
      tx
        .update(wikiRevisions)
        .set({ status: "quarantined" })
        .where(eq(wikiRevisions.id, revisionId))
        .returning({ status: wikiRevisions.status }),
    );
    expect(quarantined?.status).toBe("quarantined");

    await expectPgError(
      withOrgContext(db, null, (tx) =>
        tx
          .update(wikiRevisions)
          .set({ status: sql`'archived'` })
          .where(eq(wikiRevisions.id, revisionId)),
      ),
      /wiki_revisions_status_ck/,
    );
  });

  it("stores the claim lease, failed step, outline and finish time; pages default to position 0", async () => {
    const claimExpiresAt = new Date("2026-10-10T12:00:00.000Z");
    const finishedAt = new Date("2026-10-10T11:30:00.000Z");
    const outline = {
      pages: [{ slug: "overview", title: "Overview", summary: "What it is.", kind: "overview" }],
    };
    const revisionId = await withOrgContext(db, ORG_A, async (tx) => {
      const [revision] = await tx
        .insert(wikiRevisions)
        .values({
          repoId: privateRepoId,
          orgId: ORG_A,
          commitSha: "hhh888",
          generatorVersion: "v1",
          status: "failed",
          claimedBy: "generate-wiki:org_a:repo/run-1",
          claimExpiresAt,
          failedStep: "generatePage",
          finishedAt,
          outline,
        })
        .returning({ id: wikiRevisions.id });
      await tx.insert(wikiPages).values({
        revisionId: revision!.id,
        orgId: ORG_A,
        slug: "overview",
        title: "Overview",
        markdown: "# Overview",
      });
      return revision!.id;
    });

    const [stored] = await withOrgContext(db, ORG_A, (tx) =>
      tx.select().from(wikiRevisions).where(eq(wikiRevisions.id, revisionId)),
    );
    expect(stored).toMatchObject({
      claimedBy: "generate-wiki:org_a:repo/run-1",
      claimExpiresAt,
      failedStep: "generatePage",
      finishedAt,
      outline,
    });
    const [page] = await withOrgContext(db, ORG_A, (tx) =>
      tx.select().from(wikiPages).where(eq(wikiPages.revisionId, revisionId)),
    );
    expect(page?.position).toBe(0);
  });
});

describe("wiki reads (org and public routes)", () => {
  it("org B cannot read org A's private wiki by either route", async () => {
    // B holds the same private repository in its own Workspace (through its
    // own installation, say): sharing the repository is not sharing A's wiki.
    const repoId = await insertRepo(db, {
      fullName: "acme/tenancy-wiki",
      visibility: "private",
      orgs: [ORG_A, ORG_B],
    });
    await publishWiki(db, { repoId, orgId: ORG_A });
    await seedUser("user_wiki_a", [ORG_A]);
    await seedUser("user_wiki_b", [ORG_B]);
    const as = (userId: string) =>
      createApp({ auth: null, db, getSession: () => Promise.resolve({ user: { id: userId } }) });

    const own = await as("user_wiki_a").request(`/api/orgs/${ORG_A}/repos/${repoId}/wiki`);
    expect(own.status).toBe(200);

    for (const path of [
      "wiki",
      "wiki/pages/overview",
      "wiki/files/llms.txt",
      "wiki/files/overview.md",
    ]) {
      // Through B's own Workspace: the repository is there, A's wiki is not.
      const viaB = await as("user_wiki_b").request(`/api/orgs/${ORG_B}/repos/${repoId}/${path}`);
      expect(viaB.status, path).toBe(404);
      expect(await viaB.json()).toMatchObject({ error: "no_wiki" });
      // Through A's URL: B is no member of A.
      const viaA = await as("user_wiki_b").request(`/api/orgs/${ORG_A}/repos/${repoId}/${path}`);
      expect(viaA.status, path).toBe(403);
    }
    // The public route serves anonymous readers, and a private repository has nothing for them.
    for (const path of ["", "/pages/overview", "/files/llms.txt", "/files/overview.md"]) {
      const res = await as("user_wiki_b").request(`/api/public/wiki/acme/tenancy-wiki${path}`);
      expect(res.status, path).toBe(404);
      expect(await res.json()).toMatchObject({ error: "no_wiki" });
    }
  });
});

describe("Chat Sessions and messages through src/qa (strictly org-scoped)", () => {
  it("org B can neither read nor write org A's Chat Sessions and messages", async () => {
    // A member of A, and a repository in both Workspaces: only the org context
    // separates what each one sees, even when B's context names A's member.
    const repoId = await insertRepo(db, {
      fullName: "acme/tenancy-chat",
      visibility: "public",
      orgs: [ORG_A, ORG_B],
    });
    const revisionId = await publishWiki(db, { repoId, orgId: null });
    const userId = "user_chat_a";
    await seedUser(userId, [ORG_A]);
    const questionsInB = await countRecentQuestions(db, ORG_B);

    const session = await createChatSession(db, { orgId: ORG_A, userId, repoId, revisionId });
    expect(
      await addQuestion(db, {
        orgId: ORG_A,
        sessionId: session.id,
        text: "What does it do?",
        limit: 1_000,
      }),
    ).toMatchObject({ kind: "added" });

    // Reads: nothing of A's shows through B's context.
    expect(await loadChatSession(db, { orgId: ORG_B, userId, sessionId: session.id })).toBeNull();
    expect(await listChatSessions(db, { orgId: ORG_B, userId, repoId })).toEqual({
      sessions: [],
      nextCursor: null,
    });
    expect(await listChatMessages(db, { orgId: ORG_B, sessionId: session.id })).toEqual([]);
    expect(await countRecentQuestions(db, ORG_B)).toBe(questionsInB);

    // Writes: a message carries its session's org_id (the composite foreign key)...
    await expectPgError(
      addQuestion(db, { orgId: ORG_B, sessionId: session.id, text: "Mine now?", limit: 1_000 }),
      /chat_messages_session_org_fk/,
    );
    await expectPgError(
      saveAnswer(db, {
        orgId: ORG_B,
        sessionId: session.id,
        text: "Injected.",
        metadata: {
          outcome: "answered",
          mode: "source",
          citations: [],
          wikiPages: [],
          notice: null,
        },
        usage: {
          inputTokens: 1,
          outputTokens: 1,
          totalTokens: 2,
          cacheReadTokens: 0,
          reasoningTokens: 0,
        },
        modelUsed: "openrouter:test/model",
        keySource: "org",
      }),
      /chat_messages_session_org_fk/,
    );
    // ...and B's context cannot write a row that claims A's org (RLS).
    await expectPgError(
      withOrgContext(db, ORG_B, (tx) =>
        tx.execute(
          sql`INSERT INTO chat_messages (session_id, org_id, role, parts) VALUES (${session.id}, ${ORG_A}, 'user', '[]'::jsonb)`,
        ),
      ),
      /row-level security/,
    );
    // Nor change A's session: under RLS the update matches no row.
    const retitled = await withOrgContext(db, ORG_B, (tx) =>
      tx.execute(
        sql`UPDATE chat_sessions SET title = 'hijacked' WHERE id = ${session.id} RETURNING id`,
      ),
    );
    expect(retitled).toHaveLength(0);

    // A still sees exactly what A wrote.
    expect(
      await loadChatSession(db, { orgId: ORG_A, userId, sessionId: session.id }),
    ).toMatchObject({ title: "What does it do?" });
    expect(
      (await listChatMessages(db, { orgId: ORG_A, sessionId: session.id })).map((m) => m.text),
    ).toEqual(["What does it do?"]);
  });
});

describe("one Organization per account (ADR 0010)", () => {
  it("refuses a second membership for an account", async () => {
    const userId = "user_one_org";
    await seedUser(userId, [ORG_A]);
    await expectPgError(
      db.insert(member).values({
        id: `${userId}:second`,
        organizationId: ORG_B,
        userId,
        role: "member",
        createdAt: new Date(),
      }),
      /member_user_uq/,
    );
  });

  it("knows two roles, admin and member", async () => {
    await seedUser("user_role_owner");
    await expectPgError(
      db.insert(member).values({
        id: "user_role_owner:a",
        organizationId: ORG_A,
        userId: "user_role_owner",
        role: "owner",
        createdAt: new Date(),
      }),
      /member_role_ck/,
    );
  });

  it("keeps RLS off only the auth tables, the invitations beside them, and the global tables", async () => {
    // Better Auth's tables and org_invitations are read before an org context exists; repos is
    // global, and so are the Platform's own runs of the scheduled refresh, which belong to no
    // Organization. Any other table without RLS is a mistake.
    const rows = await db.execute<{ relname: string }>(sql`
      select c.relname
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity
      order by c.relname
    `);
    expect(rows.map((row) => row.relname)).toEqual([
      "account",
      "invitation",
      "member",
      "org_invitations",
      "organization",
      "platform_refresh_runs",
      "repos",
      "session",
      "user",
      "verification",
    ]);
  });
});

describe("deleting an Organization (ADR 0010)", () => {
  it("clears every table that has an org_id column: ORG_SCOPED_TABLES is the catalog's list", async () => {
    // Every org_id foreign key is ON DELETE RESTRICT, so deletion clears each
    // table by name (src/auth/org-deletion.ts). A new org-scoped table fails here until it joins
    // ORG_SCOPED_TABLES; test/query-plans.test.ts then fails until deleteOrgRows deletes from it.
    const rows = await db.execute<{ table_name: string }>(sql`
      select distinct table_name from information_schema.columns
      where table_schema = 'public' and column_name = 'org_id'
      order by table_name
    `);
    expect([...ORG_SCOPED_TABLES].sort()).toEqual(rows.map((row) => row.table_name));
  });
});

describe("shared Chat Sessions (ADR 0010)", () => {
  it("are read by their Organization's members, an unshared one by its author alone", async () => {
    // An admin of A, a member of A who started a chat, and a member of B.
    const repoId = await insertRepo(db, {
      fullName: "acme/tenancy-shared",
      visibility: "public",
      orgs: [ORG_A, ORG_B],
    });
    const revisionId = await publishWiki(db, { repoId, orgId: null });
    await seedUser("user_shared_admin", [ORG_A]);
    await seedUser("user_shared_author");
    await db.insert(member).values({
      id: "user_shared_author:a",
      organizationId: ORG_A,
      userId: "user_shared_author",
      role: "member",
      createdAt: new Date(),
    });
    await seedUser("user_shared_b", [ORG_B]);
    const session = await createChatSession(db, {
      orgId: ORG_A,
      userId: "user_shared_author",
      repoId,
      revisionId,
    });
    const asAdmin = { orgId: ORG_A, userId: "user_shared_admin", sessionId: session.id };
    const fromB = { orgId: ORG_B, userId: "user_shared_b", sessionId: session.id };

    // Unshared: an admin reads it no more than anyone else.
    expect(await loadReadableChatSession(db, asAdmin)).toBeNull();
    expect(
      await listSharedChatSessions(db, { orgId: ORG_A, userId: "user_shared_admin", repoId }),
    ).toEqual({ sessions: [], nextCursor: null });

    // Shared: every member of A reads it; B, through its own context, never.
    await shareChatSession(
      db,
      { orgId: ORG_A, userId: "user_shared_author", sessionId: session.id, shared: true },
      lockAccountMembership,
    );
    expect(await loadReadableChatSession(db, asAdmin)).toMatchObject({ id: session.id });
    expect(await loadReadableChatSession(db, fromB)).toBeNull();
    expect(
      await listSharedChatSessions(db, { orgId: ORG_B, userId: "user_shared_b", repoId }),
    ).toEqual({ sessions: [], nextCursor: null });
    // Only its author shares or unshares it: an admin cannot.
    expect(
      await shareChatSession(db, { ...asAdmin, shared: false }, lockAccountMembership),
    ).toBeNull();
    // Reading is all: asking stays the author's (loadChatSession is the author's own).
    expect(await loadChatSession(db, asAdmin)).toBeNull();
    expect(
      await listChatSessions(db, { orgId: ORG_A, userId: "user_shared_admin", repoId }),
    ).toEqual({ sessions: [], nextCursor: null });
  });
});

describe("due_private_refreshes (the scheduled refresh's one read across Organizations)", () => {
  let dueA: string;
  let dueB: string;
  let laterA: string;

  beforeAll(async () => {
    const inserted = await db
      .insert(repos)
      .values(
        ["due-a", "due-b", "later-a", "off-b"].map((name) => ({
          githubId: `${name}-${randomUUID()}`,
          fullName: `acme/${name}`,
          visibility: "private" as const,
          defaultBranch: "main",
        })),
      )
      .returning({ id: repos.id });
    const [a, b, later, off] = inserted.map((row) => row.id);
    dueA = a!;
    dueB = b!;
    laterA = later!;
    const now = Date.now();
    const hours = (count: number) => new Date(now + count * 60 * 60 * 1000);
    await withOrgContext(db, ORG_A, (tx) =>
      tx.insert(workspaceRepos).values([
        // Due one hour ago on a 2-hour schedule: half its interval overdue.
        {
          orgId: ORG_A,
          repoId: dueA,
          addedBy: "user_a",
          refreshIntervalHours: 2,
          refreshDueAt: hours(-1),
        },
        {
          orgId: ORG_A,
          repoId: laterA,
          addedBy: "user_a",
          refreshIntervalHours: 24,
          refreshDueAt: hours(5),
        },
      ]),
    );
    await withOrgContext(db, ORG_B, (tx) =>
      tx.insert(workspaceRepos).values([
        // Due 3 hours ago on a weekly schedule: far less of its interval overdue.
        {
          orgId: ORG_B,
          repoId: dueB,
          addedBy: "user_b",
          refreshIntervalHours: 168,
          refreshDueAt: hours(-3),
        },
        { orgId: ORG_B, repoId: off!, addedBy: "user_b" },
      ]),
    );
  });

  /** What the function lists for this test's repositories, from `orgId`'s context. */
  async function dueFrom(orgId: string | null) {
    const rows = await withOrgContext(db, orgId, (tx) =>
      tx.execute<Record<string, unknown>>(sql`SELECT * FROM due_private_refreshes(now(), 100)`),
    );
    return rows.filter((row) => [dueA, dueB, laterA].includes(row.repo_id as string));
  }

  it("lists due schedules of every Organization, from any context, most overdue first", async () => {
    for (const context of [null, ORG_A, ORG_B]) {
      const due = await dueFrom(context);
      expect(due.map((row) => [row.org_id, row.repo_id])).toEqual([
        [ORG_A, dueA],
        [ORG_B, dueB],
      ]);
    }
  });

  it("returns ids and times only", async () => {
    const [row] = await dueFrom(null);
    expect(Object.keys(row!).sort()).toEqual([
      "org_id",
      "refresh_due_at",
      "refresh_interval_hours",
      "repo_id",
    ]);
  });

  it("leaves the platform context blind to the workspace entries themselves", async () => {
    const seen = await withOrgContext(db, null, (tx) =>
      tx.select({ repoId: workspaceRepos.repoId }).from(workspaceRepos),
    );
    expect(seen).toEqual([]);
  });

  it("leaves out paused and broken entries", async () => {
    await withOrgContext(db, ORG_B, (tx) =>
      tx
        .update(workspaceRepos)
        .set({ refreshPausedReason: "source_unavailable" })
        .where(eq(workspaceRepos.repoId, dueB)),
    );
    await withOrgContext(db, ORG_A, (tx) =>
      tx.update(workspaceRepos).set({ status: "broken" }).where(eq(workspaceRepos.repoId, dueA)),
    );
    expect(await dueFrom(null)).toEqual([]);
  });
});
