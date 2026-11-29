import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import type { RunFailure } from "@clavis/shared";
import { withOrgContext, type Db } from "../src/db/client.js";
import { generationRuns, repos, wikiRevisions } from "../src/db/schema.js";
import {
  countRecentPublicRuns,
  countRecentRuns,
  findActiveRun,
  finishRun,
  RUN_TIMED_OUT_AFTER_MS,
  startRun,
  TIMED_OUT_FAILURE,
  type NewRun,
} from "../src/generation/runs.js";
import { GENERATION_EXECUTION_TIMEOUT_MS } from "../src/temporal/client.js";
import { resetTestDb, seedOrganizations, setupTestDb } from "./helpers/test-db.js";

/** Starts and finishes runs. */
const ORG_A = "org_runs_a";
/** Another tenant: never sees, finishes or counts ORG_A's runs. */
const ORG_B = "org_runs_b";
/** Owns only the runs the quota-count tests create. */
const ORG_QUOTA = "org_runs_quota";
/** Owns only the runs the execution-timeout tests create. */
const ORG_TIMEOUT = "org_runs_timeout";
/** Owns only the runs the public-wiki count tests create. */
const ORG_PUBLIC = "org_runs_public";
const USER = "user_runs";
const HOUR = 60 * 60 * 1000;

let db: Db;
let close: () => Promise<void>;
let repoId: string;
let revisionId: string;

/** A fresh Temporal execution id, as preflight records it: "<workflowId>/<runId>". */
function execution(orgId: string = ORG_A): string {
  return `generate-wiki:${orgId}:${repoId}/${randomUUID()}`;
}

function newRun(overrides: Partial<NewRun> = {}): NewRun {
  return {
    orgId: ORG_A,
    repoId,
    trigger: "add",
    triggeredBy: USER,
    workflowId: execution(overrides.orgId),
    status: "running",
    revisionId,
    ...overrides,
  };
}

/** A run as its own Organization reads it, or null when that org cannot see it. */
async function readRun(orgId: string, runId: string) {
  const rows = await withOrgContext(db, orgId, (tx) =>
    tx.select().from(generationRuns).where(eq(generationRuns.id, runId)),
  );
  return rows[0] ?? null;
}

beforeAll(async () => {
  ({ db, close } = setupTestDb());
  await resetTestDb();
  await seedOrganizations([ORG_A, ORG_B, ORG_QUOTA, ORG_TIMEOUT, ORG_PUBLIC]);
  // repos is global (no RLS) — seeded without an org context.
  const [repo] = await db
    .insert(repos)
    .values({
      githubId: `runs-${randomUUID()}`,
      fullName: "acme/widgets",
      visibility: "public",
      defaultBranch: "main",
    })
    .returning({ id: repos.id });
  repoId = repo!.id;
  // A public revision, written from the explicit platform context (writes to
  // the shared tables fail closed without one).
  const [revision] = await withOrgContext(db, null, (tx) =>
    tx
      .insert(wikiRevisions)
      .values({ repoId, orgId: null, commitSha: "a".repeat(40), generatorVersion: "test" })
      .returning({ id: wikiRevisions.id }),
  );
  revisionId = revision!.id;
});

afterAll(async () => {
  await close();
});

describe("startRun / finishRun", () => {
  it("records a running run in the organization's own context", async () => {
    const workflowId = execution();
    const runId = await startRun(db, newRun({ workflowId }));

    expect(await readRun(ORG_A, runId)).toMatchObject({
      orgId: ORG_A,
      repoId,
      revisionId,
      trigger: "add",
      triggeredBy: USER,
      workflowId,
      status: "running",
      finishedAt: null,
    });
    expect(await readRun(ORG_B, runId)).toBeNull();
  });

  it("records a cache hit as already finished", async () => {
    const runId = await startRun(db, newRun({ status: "cache_hit", trigger: "refresh" }));

    const run = await readRun(ORG_A, runId);
    expect(run?.status).toBe("cache_hit");
    expect(run?.finishedAt).toBeInstanceOf(Date);
  });

  it("returns the same run when a retried preflight starts it again", async () => {
    const workflowId = execution();
    const first = await startRun(db, newRun({ workflowId }));
    expect(await startRun(db, newRun({ workflowId }))).toBe(first);

    const rows = await withOrgContext(db, ORG_A, (tx) =>
      tx.select().from(generationRuns).where(eq(generationRuns.workflowId, workflowId)),
    );
    expect(rows).toHaveLength(1);
  });

  it("starts a new run once the execution's run has finished", async () => {
    const workflowId = execution();
    const first = await startRun(db, newRun({ workflowId }));
    await finishRun(db, { orgId: ORG_A, runId: first, status: "failed", revisionId: null });

    // generation_runs_running_uq holds only running rows, and the finished run
    // has left it: neither the same execution id nor the workflow's next
    // execution meets it again, and the finished row stays as it ended.
    const again = await startRun(db, newRun({ workflowId }));
    const next = await startRun(db, newRun({ workflowId: execution() }));
    expect(new Set([first, again, next]).size).toBe(3);
    expect((await readRun(ORG_A, first))?.status).toBe("failed");
  });

  it("returns the same run when the retried preflight claimed another revision", async () => {
    // The commit moved between two attempts of one execution, so the retry
    // claims another revision; it must still get the run the first attempt
    // started, not collide with it.
    const workflowId = execution();
    const first = await startRun(db, newRun({ workflowId }));
    const [moved] = await withOrgContext(db, null, (tx) =>
      tx
        .insert(wikiRevisions)
        .values({ repoId, orgId: null, commitSha: "b".repeat(40), generatorVersion: "test" })
        .returning({ id: wikiRevisions.id }),
    );

    expect(await startRun(db, newRun({ workflowId, revisionId: moved!.id }))).toBe(first);
    expect(await startRun(db, newRun({ workflowId, revisionId: null }))).toBe(first);

    // The row keeps its first revision until the run finishes with the one it
    // produced.
    expect((await readRun(ORG_A, first))?.revisionId).toBe(revisionId);
    await finishRun(db, { orgId: ORG_A, runId: first, status: "succeeded", revisionId: moved!.id });
    expect((await readRun(ORG_A, first))?.revisionId).toBe(moved!.id);
  });

  it("finishes a run with its outcome, revision and finish time", async () => {
    const runId = await startRun(db, newRun({ revisionId: null }));
    await finishRun(db, { orgId: ORG_A, runId, status: "succeeded", revisionId });

    const run = await readRun(ORG_A, runId);
    expect(run?.status).toBe("succeeded");
    expect(run?.revisionId).toBe(revisionId);
    expect(run?.finishedAt).toBeInstanceOf(Date);
  });

  it("keeps the recorded revision and the first finish time when a finalize is retried", async () => {
    const runId = await startRun(db, newRun());
    await finishRun(db, { orgId: ORG_A, runId, status: "failed", revisionId: null });
    const first = await readRun(ORG_A, runId);
    await finishRun(db, { orgId: ORG_A, runId, status: "failed", revisionId: null });
    const second = await readRun(ORG_A, runId);

    expect(second?.status).toBe("failed");
    expect(second?.revisionId).toBe(revisionId);
    expect(second?.finishedAt).toEqual(first?.finishedAt);
  });

  it("another organization cannot finish this organization's run", async () => {
    const runId = await startRun(db, newRun());

    await expect(
      finishRun(db, { orgId: ORG_B, runId, status: "succeeded", revisionId }),
    ).rejects.toThrow(`generation run ${runId} does not exist in organization ${ORG_B}`);
    expect((await readRun(ORG_A, runId))?.status).toBe("running");
  });
});

describe("finishRun's failure", () => {
  const failure: RunFailure = {
    kind: "user_fixable",
    reason: "llm_invalid_key",
    message: "OpenRouter rejected this organization's API key. Update it in the settings.",
    step: "outline",
  };

  it("stores why a failed run failed", async () => {
    const runId = await startRun(db, newRun());
    await finishRun(db, { orgId: ORG_A, runId, status: "failed", revisionId: null, failure });

    expect((await readRun(ORG_A, runId))?.failure).toStrictEqual(failure);
  });

  it("stores a failure only on a failed run", async () => {
    const succeeded = await startRun(db, newRun());
    await finishRun(db, {
      orgId: ORG_A,
      runId: succeeded,
      status: "succeeded",
      revisionId,
      failure,
    });
    const hit = await startRun(db, newRun({ workflowId: execution() }));
    await finishRun(db, { orgId: ORG_A, runId: hit, status: "cache_hit", revisionId, failure });
    const recorded = await startRun(db, newRun({ status: "cache_hit" }));

    expect((await readRun(ORG_A, succeeded))?.failure).toBeNull();
    expect((await readRun(ORG_A, hit))?.failure).toBeNull();
    expect((await readRun(ORG_A, recorded))?.failure).toBeNull();
  });

  it("leaves the failure empty when a failed run is finished without one", async () => {
    const runId = await startRun(db, newRun());
    await finishRun(db, { orgId: ORG_A, runId, status: "failed", revisionId: null });

    expect(await readRun(ORG_A, runId)).toMatchObject({ status: "failed", failure: null });
  });

  it("refuses a failure carrying diagnostics, which every member would read", async () => {
    const runId = await startRun(db, newRun());
    const withDetail = { ...failure, detail: "No auth credentials found" } as RunFailure;

    await expect(
      finishRun(db, {
        orgId: ORG_A,
        runId,
        status: "failed",
        revisionId: null,
        failure: withDetail,
      }),
    ).rejects.toThrow();
    expect(await readRun(ORG_A, runId)).toMatchObject({ status: "running", failure: null });
  });
});

describe("startRun against a concurrent attempt of the same execution", () => {
  // A Temporal activity attempt that timed out can still be running when its
  // retry starts, so a retried preflight's insert can meet the first attempt's
  // row before that row commits. ON CONFLICT then waits for the other
  // transaction, and under READ COMMITTED the follow-up read takes a fresh
  // snapshot that sees what it committed.

  /**
   * Inserts a running row for `workflowId` in a transaction that stays open
   * until `end` is called, as a still-running attempt holds its uncommitted
   * insert. `end("rollback")` aborts it; ending it twice changes nothing.
   */
  async function holdRunningRow(workflowId: string) {
    let end!: (outcome: "commit" | "rollback") => void;
    const ended = new Promise<"commit" | "rollback">((resolve) => (end = resolve));
    let held!: (id: string) => void;
    let failed!: (error: unknown) => void;
    const heldId = new Promise<string>((resolve, reject) => {
      held = resolve;
      failed = reject;
    });
    const done = withOrgContext(db, ORG_A, async (tx) => {
      const [row] = await tx
        .insert(generationRuns)
        .values({
          orgId: ORG_A,
          repoId,
          trigger: "add",
          triggeredBy: USER,
          workflowId,
          status: "running",
          revisionId,
        })
        .returning({ id: generationRuns.id });
      held(row!.id);
      if ((await ended) === "rollback") throw new Error("attempt rolled back");
      return row!.id;
    });
    // Settles heldId if the insert itself fails; a no-op once it has resolved.
    void done.catch(failed);
    return { id: await heldId, end, done };
  }

  /**
   * Resolves once startRun's insert waits for a lock, so the test knows it met
   * the uncommitted row instead of guessing with a sleep. Every session here is
   * the same database user, so pg_stat_activity shows their waits and queries.
   */
  async function untilStartRunWaits(): Promise<void> {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const [row] = await db.execute<{ waiting: number }>(sql`
        SELECT count(*)::int AS waiting
        FROM pg_stat_activity
        WHERE datname = current_database()
          AND pid <> pg_backend_pid()
          AND wait_event_type = 'Lock'
          AND query ILIKE '%insert into "generation_runs"%'
      `);
      if ((row?.waiting ?? 0) > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("startRun's insert did not wait for a lock within 10 s");
  }

  it("waits for the attempt's uncommitted run and returns it once it commits", async () => {
    const workflowId = execution();
    const held = await holdRunningRow(workflowId);
    try {
      const started = startRun(db, newRun({ workflowId }));
      await untilStartRunWaits();
      held.end("commit");

      expect(await held.done).toBe(held.id);
      expect(await started).toBe(held.id);
      const rows = await withOrgContext(db, ORG_A, (tx) =>
        tx.select().from(generationRuns).where(eq(generationRuns.workflowId, workflowId)),
      );
      expect(rows).toHaveLength(1);
    } finally {
      held.end("rollback");
    }
  });

  it("records its own run when the attempt it waited for rolls back", async () => {
    const workflowId = execution();
    const held = await holdRunningRow(workflowId);
    try {
      const started = startRun(db, newRun({ workflowId }));
      await untilStartRunWaits();
      held.end("rollback");

      await expect(held.done).rejects.toThrow("attempt rolled back");
      const runId = await started;
      expect(runId).not.toBe(held.id);
      expect(await readRun(ORG_A, held.id)).toBeNull();
      expect(await findActiveRun(db, ORG_A, workflowId)).toBe(runId);
    } finally {
      held.end("rollback");
    }
  });
});

describe("findActiveRun", () => {
  it("finds this execution's running run, and nothing once it has finished", async () => {
    const workflowId = execution();
    const runId = await startRun(db, newRun({ workflowId }));

    expect(await findActiveRun(db, ORG_A, workflowId)).toBe(runId);
    expect(await findActiveRun(db, ORG_A, execution())).toBeNull();

    await finishRun(db, { orgId: ORG_A, runId, status: "succeeded", revisionId: null });
    expect(await findActiveRun(db, ORG_A, workflowId)).toBeNull();
  });

  it("never finds a cache hit or another organization's run", async () => {
    const hit = execution();
    await startRun(db, newRun({ workflowId: hit, status: "cache_hit" }));
    expect(await findActiveRun(db, ORG_A, hit)).toBeNull();

    const workflowId = execution();
    const runId = await startRun(db, newRun({ workflowId }));
    expect(await findActiveRun(db, ORG_A, workflowId)).toBe(runId);
    expect(await findActiveRun(db, ORG_B, workflowId)).toBeNull();

    // Even under the same execution id, another organization's run is its own:
    // the index and the lookup are both per organization.
    const other = await startRun(db, newRun({ orgId: ORG_B, workflowId }));
    expect(other).not.toBe(runId);
    expect(await findActiveRun(db, ORG_B, workflowId)).toBe(other);
    expect(await findActiveRun(db, ORG_A, workflowId)).toBe(runId);
  });
});

describe("countRecentRuns", () => {
  beforeAll(async () => {
    const quotaRun = (overrides: Partial<NewRun> = {}) =>
      newRun({ orgId: ORG_QUOTA, ...overrides });

    await startRun(db, quotaRun());
    const succeeded = await startRun(db, quotaRun());
    await finishRun(db, { orgId: ORG_QUOTA, runId: succeeded, status: "succeeded", revisionId });
    const failed = await startRun(db, quotaRun());
    await finishRun(db, { orgId: ORG_QUOTA, runId: failed, status: "failed", revisionId: null });
    // Free: a cache hit spends no tokens.
    await startRun(db, quotaRun({ status: "cache_hit" }));
    // Outside the window: started 25 hours ago. created_at is the only column
    // set by hand; RLS still checks the org, as for any insert.
    await withOrgContext(db, ORG_QUOTA, (tx) =>
      tx.insert(generationRuns).values({
        orgId: ORG_QUOTA,
        repoId,
        trigger: "refresh",
        triggeredBy: USER,
        workflowId: execution(ORG_QUOTA),
        status: "succeeded",
        createdAt: new Date(Date.now() - 25 * HOUR),
      }),
    );
    // Another organization's run never counts towards this one's quota.
    await startRun(db, newRun({ orgId: ORG_B }));
  });

  it("counts this organization's running, succeeded and failed runs of the last 24 hours", async () => {
    expect(await countRecentRuns(db, ORG_QUOTA)).toBe(3);
  });

  it("measures the 24 hours back from the given now", async () => {
    expect(await countRecentRuns(db, ORG_QUOTA, new Date(Date.now() + 23 * HOUR))).toBe(3);
    expect(await countRecentRuns(db, ORG_QUOTA, new Date(Date.now() + 25 * HOUR))).toBe(0);
  });

  it("is zero for an organization that started nothing", async () => {
    expect(await countRecentRuns(db, "org_runs_idle")).toBe(0);
  });
});

describe("countRecentPublicRuns", () => {
  beforeAll(async () => {
    const publicRun = (overrides: Partial<NewRun> = {}) =>
      newRun({ orgId: ORG_PUBLIC, ...overrides });
    // A private revision of the Organization: its runs are not public wikis.
    const [privateRevision] = await withOrgContext(db, ORG_PUBLIC, (tx) =>
      tx
        .insert(wikiRevisions)
        .values({
          repoId,
          orgId: ORG_PUBLIC,
          commitSha: "b".repeat(40),
          generatorVersion: "test",
          keySource: "platform",
        })
        .returning({ id: wikiRevisions.id }),
    );

    await startRun(db, publicRun());
    const succeeded = await startRun(db, publicRun());
    await finishRun(db, { orgId: ORG_PUBLIC, runId: succeeded, status: "succeeded", revisionId });
    const failed = await startRun(db, publicRun());
    await finishRun(db, { orgId: ORG_PUBLIC, runId: failed, status: "failed", revisionId: null });
    // Free: a cache hit of the public wiki spends no tokens.
    await startRun(db, publicRun({ status: "cache_hit" }));
    // Not a public wiki: a private revision's run, and a run that failed before it claimed any.
    await startRun(db, publicRun({ revisionId: privateRevision!.id }));
    const unclaimed = await startRun(db, publicRun({ revisionId: null }));
    await finishRun(db, {
      orgId: ORG_PUBLIC,
      runId: unclaimed,
      status: "failed",
      revisionId: null,
    });
    // Outside the window: a public run started 25 hours ago.
    await withOrgContext(db, ORG_PUBLIC, (tx) =>
      tx.insert(generationRuns).values({
        orgId: ORG_PUBLIC,
        repoId,
        revisionId,
        trigger: "refresh",
        triggeredBy: USER,
        workflowId: execution(ORG_PUBLIC),
        status: "succeeded",
        createdAt: new Date(Date.now() - 25 * HOUR),
      }),
    );
    // Another organization's public run never counts towards this one's.
    await startRun(db, newRun({ orgId: ORG_B }));
  });

  it("counts this organization's running, succeeded and failed runs on public revisions of the last 24 hours", async () => {
    expect(await countRecentPublicRuns(db, ORG_PUBLIC)).toBe(3);
    // The overall count holds every run but the cache hit.
    expect(await countRecentRuns(db, ORG_PUBLIC)).toBe(5);
  });

  it("measures the 24 hours back from the given now", async () => {
    expect(await countRecentPublicRuns(db, ORG_PUBLIC, new Date(Date.now() + 23 * HOUR))).toBe(3);
    expect(await countRecentPublicRuns(db, ORG_PUBLIC, new Date(Date.now() + 25 * HOUR))).toBe(0);
  });

  it("is zero for an organization that started nothing", async () => {
    expect(await countRecentPublicRuns(db, "org_runs_idle")).toBe(0);
  });
});

describe("a run the execution timeout ended", () => {
  /** A run recorded `hours` ago and never finished, as a workflow the timeout ended leaves it. */
  async function runningSince(orgId: string, hours: number): Promise<string> {
    return recordedSince(orgId, hours, { status: "running" });
  }

  /** A run recorded `hours` ago that succeeded an hour later. */
  async function succeededSince(orgId: string, hours: number): Promise<string> {
    const createdAt = new Date(Date.now() - hours * HOUR);
    return recordedSince(orgId, hours, {
      status: "succeeded",
      finishedAt: new Date(createdAt.getTime() + HOUR),
    });
  }

  async function recordedSince(
    orgId: string,
    hours: number,
    end: { status: "running" | "succeeded"; finishedAt?: Date },
  ): Promise<string> {
    const [row] = await withOrgContext(db, orgId, (tx) =>
      tx
        .insert(generationRuns)
        .values({
          orgId,
          repoId,
          trigger: "refresh",
          triggeredBy: USER,
          workflowId: execution(orgId),
          revisionId,
          createdAt: new Date(Date.now() - hours * HOUR),
          ...end,
        })
        .returning({ id: generationRuns.id }),
    );
    return row!.id;
  }

  it("is closed as failed, timed_out, when the Organization's next run starts", async () => {
    const stale = await runningSince(ORG_TIMEOUT, 13);
    const recent = await runningSince(ORG_TIMEOUT, 11);
    const done = await succeededSince(ORG_TIMEOUT, 14);
    const doneBefore = await readRun(ORG_TIMEOUT, done);
    const elsewhere = await runningSince(ORG_B, 13);
    const counted = await countRecentRuns(db, ORG_TIMEOUT);

    await startRun(db, newRun({ orgId: ORG_TIMEOUT }));

    const closed = await readRun(ORG_TIMEOUT, stale);
    expect(closed).toMatchObject({ status: "failed", failure: TIMED_OUT_FAILURE });
    expect(closed?.finishedAt?.getTime()).toBe(closed!.createdAt.getTime() + 12 * HOUR);
    // Younger than the timeout: it may still be running, untouched.
    expect(await readRun(ORG_TIMEOUT, recent)).toMatchObject({
      status: "running",
      failure: null,
      finishedAt: null,
    });
    // A run that ended is left as it ended, however old.
    expect(await readRun(ORG_TIMEOUT, done)).toEqual(doneBefore);
    // Another Organization's run is closed by that Organization's next run.
    expect((await readRun(ORG_B, elsewhere))?.status).toBe("running");
    // Still counted, failed now as it was running: only the new run adds one.
    expect(await countRecentRuns(db, ORG_TIMEOUT)).toBe(counted + 1);
  });

  it("waits exactly as long as generateWiki's execution timeout", () => {
    expect(RUN_TIMED_OUT_AFTER_MS).toBe(GENERATION_EXECUTION_TIMEOUT_MS);
  });
});
