import {
  runFailure,
  type GenerationStatus,
  type WorkspaceRepo as WorkspaceRepoView,
} from "@clavis/shared";
import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { withOrgContext, type Db, type DbTx } from "../db/client.js";
import { generationRuns, repos, wikiPages, wikiRevisions } from "../db/schema.js";
import { latestRepoNotices } from "../notifications/inbox.js";
import { loadWikiSummaries } from "../wiki/serving.js";
import { storedOutline } from "../wiki/store.js";
import { listWorkspaceRepos } from "./list.js";

// The Workspace as the dashboard shows it: each repository with what it serves
// and how its Generation is going, derived from the database alone. Nothing
// here changes the pipeline: the run rows, the revision's outline and its saved
// pages already say where a run is. Every read takes a list of repositories and
// costs the same few queries however long the list is; one repository's status
// is the same read for a list of one.

type RunningRun = NonNullable<GenerationStatus["running"]>;
type LastFinishedRun = NonNullable<GenerationStatus["lastFinished"]>;
type Progress = Pick<RunningRun, "phase" | "pagesDone" | "pagesTotal">;

const PREPARING: Progress = { phase: "preparing", pagesDone: null, pagesTotal: null };

/**
 * Where the run writing this revision is. `preparing` until the outline is
 * saved (preflight, the clone, the outline call); then `pages`, k of the
 * outline's n saved; then `finishing` (artifacts, validation, publish).
 *
 * The pipeline writes the overview and architecture pages only after every
 * topic page was written or dropped, so once both are saved nothing is left
 * to write, even when a dropped topic keeps k below n. A revision that is no
 * longer generating was published or failed, and only the run's own
 * finalize step is left.
 */
function progressOf(
  revision: { status: string; outline: unknown },
  saved: ReadonlySet<string>,
): Progress {
  const outline = storedOutline(revision.outline);
  const planned = outline?.pages ?? [];
  if (planned.length === 0) {
    return revision.status === "generating" ? PREPARING : { ...PREPARING, phase: "finishing" };
  }
  const pagesDone = planned.filter((page) => saved.has(page.slug)).length;
  const pagesTotal = planned.length;
  const synthesised = planned
    .filter((page) => page.kind !== "topic")
    .every((page) => saved.has(page.slug));
  const finishing = revision.status !== "generating" || pagesDone === pagesTotal || synthesised;
  return { phase: finishing ? "finishing" : "pages", pagesDone, pagesTotal };
}

/** The progress of each revision a running run writes: its outline and its saved pages. */
async function progressByRevision(
  tx: DbTx,
  revisionIds: readonly string[],
): Promise<Map<string, Progress>> {
  const progress = new Map<string, Progress>();
  if (revisionIds.length === 0) return progress;
  const ids = [...revisionIds];
  const revisions = await tx
    .select({ id: wikiRevisions.id, status: wikiRevisions.status, outline: wikiRevisions.outline })
    .from(wikiRevisions)
    .where(inArray(wikiRevisions.id, ids));
  const pages = await tx
    .select({ revisionId: wikiPages.revisionId, slug: wikiPages.slug })
    .from(wikiPages)
    .where(inArray(wikiPages.revisionId, ids));
  const saved = new Map<string, Set<string>>();
  for (const page of pages) {
    const slugs = saved.get(page.revisionId) ?? new Set<string>();
    slugs.add(page.slug);
    saved.set(page.revisionId, slugs);
  }
  for (const revision of revisions) {
    progress.set(revision.id, progressOf(revision, saved.get(revision.id) ?? new Set()));
  }
  return progress;
}

/**
 * Each repository's newest run still going in this Organization. One query
 * reads the Organization's running runs once (generation_runs_running_uq holds
 * only those, a handful) and keeps the newest of each repository, so its cost
 * follows the running runs, not the number of repositories asked about.
 */
function runningRuns(tx: DbTx, orgId: string, repoIds: string[]) {
  return tx
    .selectDistinctOn([generationRuns.repoId], {
      repoId: generationRuns.repoId,
      id: generationRuns.id,
      trigger: generationRuns.trigger,
      revisionId: generationRuns.revisionId,
      createdAt: generationRuns.createdAt,
    })
    .from(generationRuns)
    .where(
      and(
        eq(generationRuns.orgId, orgId),
        eq(generationRuns.status, "running"),
        inArray(generationRuns.repoId, repoIds),
      ),
    )
    .orderBy(generationRuns.repoId, desc(generationRuns.createdAt), desc(generationRuns.id));
}

/**
 * Each repository's last finished run in this Organization: succeeded, failed
 * or a cache hit, newest finish first. One query: a lateral read per
 * repository of the finished runs only (generation_runs_repo_finished_idx).
 */
function finishedRuns(tx: DbTx, orgId: string, repoIds: string[]) {
  const newest = tx
    .select({
      id: generationRuns.id,
      trigger: generationRuns.trigger,
      status: generationRuns.status,
      failure: generationRuns.failure,
      createdAt: generationRuns.createdAt,
      finishedAt: generationRuns.finishedAt,
    })
    .from(generationRuns)
    .where(
      and(
        eq(generationRuns.orgId, orgId),
        eq(generationRuns.repoId, repos.id),
        ne(generationRuns.status, "running"),
      ),
    )
    // finishRun and a cache hit always set finished_at; created_at only
    // stands in for a row written by other means, as it does for a revision.
    .orderBy(
      sql`coalesce(${generationRuns.finishedAt}, ${generationRuns.createdAt}) desc`,
      desc(generationRuns.id),
    )
    .limit(1)
    .as("finished_run");
  return tx
    .select({
      repoId: repos.id,
      id: newest.id,
      trigger: newest.trigger,
      status: newest.status,
      failure: newest.failure,
      createdAt: newest.createdAt,
      finishedAt: newest.finishedAt,
    })
    .from(repos)
    .innerJoinLateral(newest, sql`true`)
    .where(inArray(repos.id, repoIds));
}

/** A finished run as the status shows it. Its failure is read through the shared schema. */
function lastFinishedOf(
  run: Awaited<ReturnType<typeof finishedRuns>>[number],
): LastFinishedRun | null {
  // The status test only narrows the type: the query already left running runs out.
  if (run.status === "running") return null;
  // A failed run recorded before failures were (migration 0012) has none.
  const failure =
    run.status === "failed" && run.failure !== null ? runFailure.safeParse(run.failure) : null;
  if (failure?.success === false) {
    // finishRun parses before it writes, so only another writer gets here. The
    // warning names the run only: the stored value could hold anything.
    console.warn(`generation run ${run.id}: failure skipped, it does not match the run contract`);
  }
  return {
    runId: run.id,
    trigger: run.trigger,
    status: run.status,
    finishedAt: (run.finishedAt ?? run.createdAt).toISOString(),
    failure: failure?.success ? failure.data : null,
  };
}

/**
 * The Generation status of each repository for one member: the run going now
 * with its phase, the last finished run with its failure, and the member's
 * newest notification about the repository, which is all there is of an
 * attempt refused before any run was recorded (a quota, a missing commit).
 * Runs are the Organization's (RLS keeps every other Organization's out); the
 * notice is the member's own. Every repository asked about has an entry.
 */
export async function getGenerationStatuses(
  db: Db,
  target: { orgId: string; userId: string; repoIds: readonly string[] },
): Promise<Map<string, GenerationStatus>> {
  const { orgId, userId } = target;
  const repoIds = [...new Set(target.repoIds)];
  const statuses = new Map<string, GenerationStatus>();
  if (repoIds.length === 0) return statuses;

  const runs = await withOrgContext(db, orgId, async (tx) => {
    const running = await runningRuns(tx, orgId, repoIds);
    const progress = await progressByRevision(tx, [
      ...new Set(running.flatMap((run) => (run.revisionId === null ? [] : [run.revisionId]))),
    ]);
    return {
      running: new Map(
        running.map((run): [string, RunningRun] => [
          run.repoId,
          {
            runId: run.id,
            trigger: run.trigger,
            startedAt: run.createdAt.toISOString(),
            ...((run.revisionId === null ? undefined : progress.get(run.revisionId)) ?? PREPARING),
          },
        ]),
      ),
      finished: new Map(
        (await finishedRuns(tx, orgId, repoIds)).map((run) => [run.repoId, lastFinishedOf(run)]),
      ),
    };
  });
  const notices = await latestRepoNotices(db, { orgId, userId, repoIds });

  for (const repoId of repoIds) {
    statuses.set(repoId, {
      running: runs.running.get(repoId) ?? null,
      lastFinished: runs.finished.get(repoId) ?? null,
      lastNotice: notices.get(repoId) ?? null,
    });
  }
  return statuses;
}

/** One repository's Generation status for one member: getGenerationStatuses for one. */
export async function getGenerationStatus(
  db: Db,
  target: { orgId: string; repoId: string; userId: string },
): Promise<GenerationStatus> {
  const statuses = await getGenerationStatuses(db, { ...target, repoIds: [target.repoId] });
  return statuses.get(target.repoId) ?? { running: null, lastFinished: null, lastNotice: null };
}

/**
 * listWorkspaceRepos plus each repository's wiki summary and Generation status.
 *
 * Sorted by name, case-insensitively, so a polled list keeps its order. The
 * same few queries whatever the number of repositories: the entries, the
 * serving decision and the summaries, the runs, and the member's notices.
 */
export async function listWorkspace(
  db: Db,
  orgId: string,
  userId: string,
): Promise<WorkspaceRepoView[]> {
  const entries = await listWorkspaceRepos(db, orgId);
  // Code-unit order, not localeCompare, so every server sorts alike.
  const compare = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);
  entries.sort(
    (a, b) =>
      compare(a.fullName.toLowerCase(), b.fullName.toLowerCase()) || compare(a.repoId, b.repoId),
  );
  if (entries.length === 0) return [];
  const repoIds = entries.map((entry) => entry.repoId);
  const [wikis, statuses] = await Promise.all([
    // What a member of this Organization is served, as getServingRevisions decides it.
    loadWikiSummaries(db, { orgId, repoIds }),
    getGenerationStatuses(db, { orgId, userId, repoIds }),
  ]);
  return entries.map((entry) => ({
    ...entry,
    wiki: wikis.get(entry.repoId) ?? null,
    generation: statuses.get(entry.repoId) ?? {
      running: null,
      lastFinished: null,
      lastNotice: null,
    },
  }));
}
