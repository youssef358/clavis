import { runFailure, type RunFailure } from "@clavis/shared";
import { and, count, eq, gt, isNull, lt, ne, sql } from "drizzle-orm";
import { withOrgContext, type Db, type DbTx } from "../db/client.js";
import { generationRuns, wikiRevisions } from "../db/schema.js";
import type { RunTrigger } from "./job.js";

/** The Generation quota counts runs over a rolling window this long. */
const QUOTA_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * How long a run row can be `running` while its execution still runs:
 * generateWiki's execution timeout (GENERATION_EXECUTION_TIMEOUT_MS in
 * src/temporal/client.ts, which a test pins equal), counted from the
 * workflow's start, which comes before the row. A row still `running` past it
 * belongs to an execution Temporal has ended.
 */
export const RUN_TIMED_OUT_AFTER_MS = 12 * 60 * 60 * 1000;

/** Why a run the execution timeout ended failed, as its row and the Generation status say it. */
export const TIMED_OUT_FAILURE: RunFailure = {
  kind: "system",
  reason: "timed_out",
  message:
    "Generation ran past its 12-hour limit and was stopped. Refresh the repository to try again.",
  step: null,
};

/**
 * Closes the Organization's runs that Temporal's execution timeout ended:
 * still `running` more than RUN_TIMED_OUT_AFTER_MS after they were recorded.
 * The timeout ends the workflow without running its finalize activity, so
 * nothing else ever finishes them, and the Generation status would show a run
 * that never ends. Each becomes `failed` with TIMED_OUT_FAILURE, finished at
 * the latest moment the timeout can have ended it. As failed runs they keep
 * counting toward the quota for the rest of their 24 hours, as they did while
 * `running`.
 *
 * RLS gives no process a view across Organizations, so an Organization's own
 * Generations close its runs: preflight at its start, before anything can
 * refuse, and startRun again for a caller that starts a run without it. The
 * close is idempotent.
 */
export async function closeTimedOutRuns(tx: DbTx, orgId: string): Promise<void> {
  const timedOutAfter = sql`make_interval(secs => ${RUN_TIMED_OUT_AFTER_MS / 1000}::double precision)`;
  await tx
    .update(generationRuns)
    .set({
      status: "failed",
      failure: TIMED_OUT_FAILURE,
      finishedAt: sql`${generationRuns.createdAt} + ${timedOutAfter}`,
    })
    .where(
      and(
        eq(generationRuns.orgId, orgId),
        eq(generationRuns.status, "running"),
        lt(generationRuns.createdAt, sql`now() - ${timedOutAfter}`),
      ),
    );
}

/**
 * How many Generation Runs this Organization started in the 24 hours before
 * `now` — the number the per-Organization quota Guardrail compares against
 * its limit.
 *
 * Cache hits are left out: they cost no model tokens, so the quota keeps them
 * free. Failed runs count, because a run can fail after most of its tokens
 * are spent. Only the lower bound is applied: `created_at` comes from the
 * database clock, and an upper bound at the caller's `now` would let a little
 * clock skew between the worker and Postgres hide a run that just started.
 */
export async function countRecentRuns(
  db: Db,
  orgId: string,
  now: Date = new Date(),
): Promise<number> {
  const since = new Date(now.getTime() - QUOTA_WINDOW_MS);
  const rows = await withOrgContext(db, orgId, (tx) =>
    tx
      .select({ runs: count() })
      .from(generationRuns)
      .where(
        and(
          eq(generationRuns.orgId, orgId),
          gt(generationRuns.createdAt, since),
          ne(generationRuns.status, "cache_hit"),
        ),
      ),
  );
  return rows[0]?.runs ?? 0;
}

/**
 * How many public wikis this Organization had Clavis's key generate in the 24
 * hours before `now`: its runs, counted as countRecentRuns counts them, whose
 * revision is a public one. A run that failed before it claimed a revision has
 * none and spent nothing, so it is left out with the cache hits.
 *
 * The Organization's runs of the window are few and come from the quota's
 * index; each one's revision is then read by its id. Under RLS the
 * Organization sees every public revision, which is all this asks of them.
 */
export async function countRecentPublicRuns(
  db: Db,
  orgId: string,
  now: Date = new Date(),
): Promise<number> {
  const since = new Date(now.getTime() - QUOTA_WINDOW_MS);
  const rows = await withOrgContext(db, orgId, (tx) =>
    tx
      .select({ runs: count() })
      .from(generationRuns)
      .innerJoin(wikiRevisions, eq(wikiRevisions.id, generationRuns.revisionId))
      .where(
        and(
          eq(generationRuns.orgId, orgId),
          gt(generationRuns.createdAt, since),
          ne(generationRuns.status, "cache_hit"),
          isNull(wikiRevisions.orgId),
        ),
      ),
  );
  return rows[0]?.runs ?? 0;
}

/** The id of this execution's running run, read inside an org context. */
async function runningRunOf(tx: DbTx, orgId: string, executionId: string): Promise<string | null> {
  const rows = await tx
    .select({ id: generationRuns.id })
    .from(generationRuns)
    .where(
      and(
        eq(generationRuns.orgId, orgId),
        eq(generationRuns.workflowId, executionId),
        eq(generationRuns.status, "running"),
      ),
    )
    .limit(1);
  return rows[0]?.id ?? null;
}

/**
 * A Temporal execution's id, `<workflowId>/<runId>`: the string a run row's
 * `workflow_id` and its revision's claimant both hold. Preflight records a run
 * under it and the failure path finds that run again by it, so both build it
 * here.
 */
export function executionId(workflowId: string, runId: string): string {
  return `${workflowId}/${runId}`;
}

/**
 * The run this Temporal execution (`<workflowId>/<runId>`) has started and not
 * yet finished, or null. Preflight asks before its quota check and skips the
 * check when this finds a run: Temporal retried preflight after `startRun`
 * committed, the count already includes this very run, and checking again
 * would refuse an Organization at its limit the run it was already granted.
 */
export async function findActiveRun(
  db: Db,
  orgId: string,
  executionId: string,
): Promise<string | null> {
  return withOrgContext(db, orgId, (tx) => runningRunOf(tx, orgId, executionId));
}

export interface NewRun {
  orgId: string;
  repoId: string;
  trigger: RunTrigger;
  /** The member who added or refreshed the repository; null for a scheduled run. */
  triggeredBy: string | null;
  /** The Temporal execution, `<workflowId>/<runId>`: the same string as the claimant. */
  workflowId: string;
  status: "running" | "cache_hit";
  revisionId: string | null;
}

/**
 * Records the start of a Generation Run and returns its id. A cache hit is
 * finished the moment it is recorded.
 *
 * A running run is recorded once per execution. Temporal retries the
 * preflight activity when it fails after this insert has committed, and the
 * retry may even claim another revision, because the commit moved in between.
 * A second row would count twice against the quota and stay "running"
 * forever. The partial unique index `generation_runs_running_uq` is the
 * arbiter: the insert does nothing on conflict, and the existing row's id is
 * returned. That row keeps the revision it was started with until `finishRun`
 * records the one the run actually produced. Cache hits are outside the index
 * and are not deduplicated: a duplicate costs nothing.
 *
 * Every start also closes the Organization's runs that the execution timeout
 * ended (closeTimedOutRuns), in the transaction that records the run.
 * Preflight has already closed them before its quota count; this covers a
 * caller that starts a run without preflight.
 */
export async function startRun(db: Db, run: NewRun): Promise<string> {
  return withOrgContext(db, run.orgId, async (tx) => {
    await closeTimedOutRuns(tx, run.orgId);
    const inserted = await tx
      .insert(generationRuns)
      .values({
        orgId: run.orgId,
        repoId: run.repoId,
        revisionId: run.revisionId,
        trigger: run.trigger,
        triggeredBy: run.triggeredBy,
        workflowId: run.workflowId,
        status: run.status,
        finishedAt: run.status === "cache_hit" ? sql`now()` : null,
      })
      .onConflictDoNothing({
        target: [generationRuns.orgId, generationRuns.workflowId],
        where: sql`${generationRuns.status} = 'running'`,
      })
      .returning({ id: generationRuns.id });
    if (inserted[0]) return inserted[0].id;

    const existing = await runningRunOf(tx, run.orgId, run.workflowId);
    if (existing === null) {
      // The conflicting run finished between the insert and this read. Failing
      // lets the activity's retry insert afresh.
      throw new Error(`generation run of ${run.workflowId} finished while it was being started`);
    }
    return existing;
  });
}

export interface FinishedRun {
  orgId: string;
  runId: string;
  status: "succeeded" | "failed" | "cache_hit";
  /** null keeps the revision recorded at start (a failure before the claim has none). */
  revisionId: string | null;
  /** Stored only on a failed run; ignored otherwise. */
  failure?: RunFailure | null;
}

/**
 * Records how a Generation Run ended. Safe to repeat — a retried finalize
 * activity writes the same outcome and keeps the first finish time.
 *
 * A failed run also records why, which every member of the Organization reads
 * in the Generation status: kind, reason, message and step, checked against
 * the strict shared schema before anything is written, so the worker's
 * diagnostics (which can quote a provider's answer) are refused here, as
 * notify() refuses them. A run that did not fail never gets a failure.
 *
 * A run this Organization cannot see is an error, not a silent no-op: under
 * RLS another org's run id matches nothing, and quietly succeeding would
 * leave this org's real run "running" forever.
 */
export async function finishRun(db: Db, run: FinishedRun): Promise<void> {
  const failure =
    run.status === "failed" && run.failure ? runFailure.parse(run.failure) : undefined;
  const updated = await withOrgContext(db, run.orgId, (tx) =>
    tx
      .update(generationRuns)
      .set({
        status: run.status,
        finishedAt: sql`COALESCE(${generationRuns.finishedAt}, now())`,
        ...(run.revisionId === null ? {} : { revisionId: run.revisionId }),
        ...(failure === undefined ? {} : { failure }),
      })
      .where(and(eq(generationRuns.id, run.runId), eq(generationRuns.orgId, run.orgId)))
      .returning({ id: generationRuns.id }),
  );
  if (updated.length === 0) {
    throw new Error(`generation run ${run.runId} does not exist in organization ${run.orgId}`);
  }
}
