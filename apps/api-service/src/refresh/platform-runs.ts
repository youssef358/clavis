import type { RunFailure } from "@clavis/shared";
import { and, eq, sql } from "drizzle-orm";
import { withOrgContext, type Db } from "../db/client.js";
import { platformRefreshRuns } from "../db/schema.js";

export type PlatformRunStatus = "running" | "succeeded" | "failed" | "cache_hit";

/**
 * Records a run of the Platform's own scheduled refresh of a public wiki. It
 * belongs to no Organization, so it counts against no quota and is never
 * shown in a Generation status. `workflowId` is the execution,
 * `<workflowId>/<runId>`: at most one running row each, so a retried
 * preflight that claims again updates the row its earlier attempt wrote with
 * the revision it holds now.
 */
export async function startPlatformRun(
  db: Db,
  run: {
    repoId: string;
    revisionId: string;
    commitSha: string;
    workflowId: string;
    status: "running" | "cache_hit";
  },
): Promise<string> {
  const [row] = await withOrgContext(db, null, (tx) =>
    tx
      .insert(platformRefreshRuns)
      .values({
        ...run,
        finishedAt: run.status === "running" ? null : sql`now()`,
      })
      .onConflictDoUpdate({
        target: platformRefreshRuns.workflowId,
        targetWhere: sql`status = 'running'`,
        set: { revisionId: run.revisionId, commitSha: run.commitSha },
      })
      .returning({ id: platformRefreshRuns.id }),
  );
  return row!.id;
}

/** The running row this execution wrote, if any. */
export async function findRunningPlatformRun(db: Db, workflowId: string): Promise<string | null> {
  const [row] = await withOrgContext(db, null, (tx) =>
    tx
      .select({ id: platformRefreshRuns.id })
      .from(platformRefreshRuns)
      .where(
        and(
          eq(platformRefreshRuns.workflowId, workflowId),
          eq(platformRefreshRuns.status, "running"),
        ),
      ),
  );
  return row?.id ?? null;
}

/** Ends a running Platform run; a run already ended is left as it is. */
export async function finishPlatformRun(
  db: Db,
  run: {
    runId: string;
    status: Exclude<PlatformRunStatus, "running">;
    revisionId?: string;
    failure?: RunFailure;
  },
): Promise<void> {
  await withOrgContext(db, null, (tx) =>
    tx
      .update(platformRefreshRuns)
      .set({
        status: run.status,
        finishedAt: sql`now()`,
        ...(run.revisionId === undefined ? {} : { revisionId: run.revisionId }),
        ...(run.failure === undefined ? {} : { failure: run.failure }),
      })
      .where(and(eq(platformRefreshRuns.id, run.runId), eq(platformRefreshRuns.status, "running"))),
  );
}
