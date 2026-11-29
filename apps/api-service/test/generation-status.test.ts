import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  generationStatus,
  workspaceRepoList,
  type GenerationNotificationPayload,
  type GenerationStatus,
  type RunFailure,
} from "@clavis/shared";
import { withOrgContext, type Db } from "../src/db/client.js";
import { generationRuns, workspaceRepos } from "../src/db/schema.js";
import { finishRun, startRun } from "../src/generation/runs.js";
import { notify } from "../src/notifications/notify.js";
import { getGenerationStatus, listWorkspace } from "../src/repos/status.js";
import { loadWikiView } from "../src/wiki/serving.js";
import {
  claimRevision,
  failRevision,
  publishRevision,
  saveOutline,
  upsertPage,
} from "../src/wiki/store.js";
import type { ClaimRef, Outline } from "../src/wiki/types.js";
import { resetTestDb, seedOrganizations, seedUser, setupTestDb } from "./helpers/test-db.js";
import { insertRepo, planned, publishWiki, storedPage } from "./helpers/wiki-fixture.js";

/** The Organization whose status is read. */
const ORG = "org_status_a";
/** Another tenant: its runs of a shared public repository never show in ORG's status. */
const OTHER_ORG = "org_status_b";
/** Only the Workspace-list tests add repositories here, so the list is exactly theirs. */
const LIST_ORG = "org_status_list";
const USER = "user_status";
/** Another member of ORG: their notifications are theirs alone. */
const OTHER_USER = "user_status_other";
const OTHER_ORG_USER = "user_status_b";

const VERSION = "2026-11-08.1+openrouter:test/model";
const COMMIT = "a".repeat(40);
const NEXT_COMMIT = "b".repeat(40);

/** Four pages, as the outline step plans them: the two synthesis pages, then two topics. */
const OUTLINE: Outline = {
  pages: [
    planned("overview", "overview"),
    planned("architecture", "architecture"),
    planned("core", "topic"),
    planned("storage", "topic"),
  ],
};

const OUTLINE_FAILURE: RunFailure = {
  kind: "system",
  reason: "llm_platform",
  message: "Generation failed during the outline step.",
  step: "outline",
};

let db: Db;
let close: () => Promise<void>;

beforeAll(async () => {
  ({ db, close } = setupTestDb());
  await resetTestDb();
  await seedOrganizations([ORG, OTHER_ORG, LIST_ORG]);
  await seedUser(USER, [ORG]);
  await seedUser(OTHER_USER, [ORG]);
  await seedUser(OTHER_ORG_USER, [OTHER_ORG]);
});

afterAll(async () => {
  await close();
});

/** A repository in ORG's Workspace (and in any other given Workspace). */
function repoIn(name: string, orgs: string[] = [ORG]): Promise<string> {
  return insertRepo(db, { fullName: `acme/${name}`, visibility: "public", orgs });
}

/**
 * A Generation as preflight starts one: the revision claimed for a fresh
 * execution, then the running run recorded under that execution with the
 * claimed revision. Returns the run and the claim the pipeline writes with.
 */
async function startGeneration(
  repoId: string,
  options: { orgId?: string; commitSha?: string; trigger?: "add" | "refresh" } = {},
): Promise<{ runId: string; ref: ClaimRef }> {
  const orgId = options.orgId ?? ORG;
  const claimant = `generate-wiki:${orgId}:${repoId}/${randomUUID()}`;
  const claimed = await claimRevision(
    db,
    { repoId, orgId: null, commitSha: options.commitSha ?? COMMIT, generatorVersion: VERSION },
    claimant,
    "platform",
  );
  if (claimed.kind !== "claimed") throw new Error(`claim answered ${claimed.kind}`);
  const runId = await startRun(db, {
    orgId,
    repoId,
    trigger: options.trigger ?? "add",
    triggeredBy: USER,
    workflowId: claimant,
    status: "running",
    revisionId: claimed.revisionId,
  });
  return { runId, ref: { revisionId: claimed.revisionId, orgId: null, claimant } };
}

/** A run recorded and finished at once, as finalizeSuccess and finalizeFailure finish one. */
async function finishedRun(
  repoId: string,
  status: "succeeded" | "failed",
  failure?: RunFailure,
): Promise<string> {
  const runId = await startRun(db, {
    orgId: ORG,
    repoId,
    trigger: "refresh",
    triggeredBy: USER,
    workflowId: `generate-wiki:${ORG}:${repoId}/${randomUUID()}`,
    status: "running",
    revisionId: null,
  });
  await finishRun(db, { orgId: ORG, runId, status, revisionId: null, failure });
  return runId;
}

/** A run row as its Organization reads it. */
async function runRow(runId: string) {
  const [row] = await withOrgContext(db, ORG, (tx) =>
    tx.select().from(generationRuns).where(eq(generationRuns.id, runId)),
  );
  if (!row) throw new Error(`run ${runId} not found`);
  return row;
}

/** The status as the route sends it; parsing it proves it meets the shared contract. */
async function statusOf(
  repoId: string,
  target: { orgId?: string; userId?: string } = {},
): Promise<GenerationStatus> {
  const status = await getGenerationStatus(db, {
    orgId: target.orgId ?? ORG,
    repoId,
    userId: target.userId ?? USER,
  });
  expect(generationStatus.parse(status)).toEqual(status);
  return status;
}

function failedNotice(repoId: string, reason: string, message: string) {
  const payload: GenerationNotificationPayload = {
    repoId,
    repoFullName: "acme/widgets",
    revisionId: null,
    outcome: "failed",
    failure: { kind: "user_fixable", reason, message },
  };
  return payload;
}

describe("getGenerationStatus: the run going now", () => {
  it("reports nothing for a repository that never generated", async () => {
    const repoId = await repoIn("idle");
    expect(await statusOf(repoId)).toEqual({ running: null, lastFinished: null, lastNotice: null });
  });

  it("is preparing while the run has no revision", async () => {
    const repoId = await repoIn("no-revision");
    const runId = await startRun(db, {
      orgId: ORG,
      repoId,
      trigger: "refresh",
      triggeredBy: USER,
      workflowId: `generate-wiki:${ORG}:${repoId}/${randomUUID()}`,
      status: "running",
      revisionId: null,
    });

    const { running } = await statusOf(repoId);
    expect(running).toEqual({
      runId,
      trigger: "refresh",
      startedAt: (await runRow(runId)).createdAt.toISOString(),
      phase: "preparing",
      pagesDone: null,
      pagesTotal: null,
    });
  });

  it("is preparing until the claimed revision has an outline", async () => {
    const repoId = await repoIn("no-outline");
    const { runId } = await startGeneration(repoId);

    expect((await statusOf(repoId)).running).toMatchObject({
      runId,
      trigger: "add",
      phase: "preparing",
      pagesDone: null,
      pagesTotal: null,
    });
  });

  it("counts the outline's pages as they are saved", async () => {
    const repoId = await repoIn("writing");
    const { ref } = await startGeneration(repoId);
    await saveOutline(db, ref, OUTLINE);

    expect((await statusOf(repoId)).running).toMatchObject({
      phase: "pages",
      pagesDone: 0,
      pagesTotal: 4,
    });

    await upsertPage(db, ref, storedPage("core", 2));
    await upsertPage(db, ref, storedPage("storage", 3));
    expect((await statusOf(repoId)).running).toMatchObject({
      phase: "pages",
      pagesDone: 2,
      pagesTotal: 4,
    });

    // The overview is written after every topic page; architecture comes last.
    await upsertPage(db, ref, storedPage("overview", 0));
    expect((await statusOf(repoId)).running).toMatchObject({
      phase: "pages",
      pagesDone: 3,
      pagesTotal: 4,
    });
  });

  it("is finishing once every page is saved", async () => {
    const repoId = await repoIn("all-saved");
    const { ref } = await startGeneration(repoId);
    await saveOutline(db, ref, OUTLINE);
    for (const [position, page] of OUTLINE.pages.entries()) {
      await upsertPage(db, ref, storedPage(page.slug, position));
    }

    expect((await statusOf(repoId)).running).toMatchObject({
      phase: "finishing",
      pagesDone: 4,
      pagesTotal: 4,
    });
  });

  it("is finishing once both synthesis pages are saved, though a topic page was dropped", async () => {
    // A dropped topic page is never saved; the synthesis pages are written only
    // after every topic page was written or dropped, so nothing is left to write.
    const repoId = await repoIn("dropped-topic");
    const { ref } = await startGeneration(repoId);
    await saveOutline(db, ref, OUTLINE);
    await upsertPage(db, ref, storedPage("core", 2));
    await upsertPage(db, ref, storedPage("overview", 0));
    await upsertPage(db, ref, storedPage("architecture", 1));

    expect((await statusOf(repoId)).running).toMatchObject({
      phase: "finishing",
      pagesDone: 3,
      pagesTotal: 4,
    });
  });

  it("is finishing once the revision stops generating, before the run is finished", async () => {
    const published = await repoIn("published-unfinished");
    const writing = await startGeneration(published);
    await saveOutline(db, writing.ref, OUTLINE);
    for (const [position, page] of OUTLINE.pages.entries()) {
      await upsertPage(db, writing.ref, storedPage(page.slug, position));
    }
    await publishRevision(db, {
      ...writing.ref,
      repoId: published,
      keepSlugs: OUTLINE.pages.map((page) => page.slug),
      modelUsed: "test/model",
    });

    // Failed while writing topic pages: one of four saved, nothing left to write.
    const stopped = await repoIn("failed-writing");
    const topics = await startGeneration(stopped);
    await saveOutline(db, topics.ref, OUTLINE);
    await upsertPage(db, topics.ref, storedPage("core", 2));
    await failRevision(db, topics.ref, {
      step: "pages",
      message: "Generation failed during the pages step.",
      detail: null,
    });

    // Failed at the outline step: the revision has no outline to count.
    const failed = await repoIn("failed-unfinished");
    const outlining = await startGeneration(failed);
    await failRevision(db, outlining.ref, {
      step: "outline",
      message: OUTLINE_FAILURE.message,
      detail: null,
    });

    expect((await statusOf(published)).running).toMatchObject({
      runId: writing.runId,
      phase: "finishing",
      pagesDone: 4,
      pagesTotal: 4,
    });
    expect((await statusOf(stopped)).running).toMatchObject({
      runId: topics.runId,
      phase: "finishing",
      pagesDone: 1,
      pagesTotal: 4,
    });
    expect((await statusOf(failed)).running).toMatchObject({
      runId: outlining.runId,
      phase: "finishing",
      pagesDone: null,
      pagesTotal: null,
    });
  });

  it("follows the newest running run", async () => {
    const repoId = await repoIn("two-running");
    await startGeneration(repoId);
    const newer = await startGeneration(repoId, { commitSha: NEXT_COMMIT, trigger: "refresh" });

    expect((await statusOf(repoId)).running).toMatchObject({
      runId: newer.runId,
      trigger: "refresh",
    });
  });
});

describe("getGenerationStatus: the last finished run", () => {
  it("carries a failed run's failure, which never holds the diagnostics", async () => {
    const repoId = await repoIn("failed");
    const runId = await finishedRun(repoId, "failed", OUTLINE_FAILURE);

    expect((await statusOf(repoId)).lastFinished).toEqual({
      runId,
      trigger: "refresh",
      status: "failed",
      finishedAt: (await runRow(runId)).finishedAt?.toISOString(),
      failure: OUTLINE_FAILURE,
    });
  });

  it("never sends a stored failure the contract refuses, diagnostics included", async () => {
    // Written around finishRun, which would refuse it: only another writer can.
    const repoId = await repoIn("foreign-failure");
    const [row] = await withOrgContext(db, ORG, (tx) =>
      tx
        .insert(generationRuns)
        .values({
          orgId: ORG,
          repoId,
          trigger: "add",
          triggeredBy: USER,
          workflowId: `generate-wiki:${ORG}:${repoId}/${randomUUID()}`,
          status: "failed",
          finishedAt: new Date(),
          failure: { ...OUTLINE_FAILURE, detail: "No auth credentials found" },
        })
        .returning({ id: generationRuns.id }),
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect((await statusOf(repoId)).lastFinished).toMatchObject({
        runId: row?.id,
        status: "failed",
        failure: null,
      });
      expect(warn).toHaveBeenCalledWith(
        `generation run ${row?.id}: failure skipped, it does not match the run contract`,
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("reads a failed run recorded before failures were as failed, with no failure", async () => {
    const repoId = await repoIn("failed-before-0012");
    const runId = await finishedRun(repoId, "failed");

    expect((await statusOf(repoId)).lastFinished).toMatchObject({
      runId,
      status: "failed",
      failure: null,
    });
  });

  it("reports a cache hit as a finished run", async () => {
    const repoId = await repoIn("cache-hit");
    const runId = await startRun(db, {
      orgId: ORG,
      repoId,
      trigger: "refresh",
      triggeredBy: USER,
      workflowId: `generate-wiki:${ORG}:${repoId}/${randomUUID()}`,
      status: "cache_hit",
      revisionId: null,
    });

    expect(await statusOf(repoId)).toEqual({
      running: null,
      lastFinished: {
        runId,
        trigger: "refresh",
        status: "cache_hit",
        finishedAt: (await runRow(runId)).finishedAt?.toISOString(),
        failure: null,
      },
      lastNotice: null,
    });
  });

  it("is the newest finished run, beside the run going now", async () => {
    const repoId = await repoIn("history");
    await finishedRun(repoId, "failed", OUTLINE_FAILURE);
    const succeeded = await finishedRun(repoId, "succeeded");
    const { runId: going } = await startGeneration(repoId);

    const status = await statusOf(repoId);
    expect(status.running?.runId).toBe(going);
    expect(status.lastFinished).toMatchObject({
      runId: succeeded,
      status: "succeeded",
      failure: null,
    });
  });
});

describe("getGenerationStatus: the member's last notice", () => {
  it("reports an attempt refused before any run was recorded", async () => {
    const repoId = await repoIn("refused");
    const payload = failedNotice(repoId, "quota_exceeded", "This organization used its quota.");
    await notify(db, { orgId: ORG, userId: USER, type: "generation.failed", payload });

    const status = await statusOf(repoId);
    expect(status.running).toBeNull();
    expect(status.lastFinished).toBeNull();
    expect(status.lastNotice).toEqual({
      notificationId: expect.any(String) as string,
      createdAt: expect.any(String) as string,
      payload,
    });
  });

  it("shows the member's own notice, never another member's", async () => {
    const repoId = await repoIn("their-notice");
    const payload = failedNotice(repoId, "llm_invalid_key", "Update the key in the settings.");
    await notify(db, { orgId: ORG, userId: OTHER_USER, type: "generation.failed", payload });

    expect((await statusOf(repoId)).lastNotice).toBeNull();
    expect((await statusOf(repoId, { userId: OTHER_USER })).lastNotice?.payload).toEqual(payload);
  });
});

describe("getGenerationStatus: tenancy", () => {
  it("never shows another organization's runs of a repository both Workspaces hold", async () => {
    const repoId = await repoIn("shared", [ORG, OTHER_ORG]);
    const { runId: theirs } = await startGeneration(repoId, { orgId: OTHER_ORG });
    const theirFailure = await startRun(db, {
      orgId: OTHER_ORG,
      repoId,
      trigger: "add",
      triggeredBy: OTHER_ORG_USER,
      workflowId: `generate-wiki:${OTHER_ORG}:${repoId}/${randomUUID()}`,
      status: "running",
      revisionId: null,
    });
    await finishRun(db, {
      orgId: OTHER_ORG,
      runId: theirFailure,
      status: "failed",
      revisionId: null,
      failure: OUTLINE_FAILURE,
    });

    // Not vacuous: the other Organization sees both of its runs.
    const theirStatus = await statusOf(repoId, { orgId: OTHER_ORG, userId: OTHER_ORG_USER });
    expect(theirStatus.running?.runId).toBe(theirs);
    expect(theirStatus.lastFinished?.runId).toBe(theirFailure);

    expect(await statusOf(repoId)).toEqual({ running: null, lastFinished: null, lastNotice: null });
  });
});

describe("listWorkspace", () => {
  it("is empty for a Workspace with no repository", async () => {
    expect(await listWorkspace(db, "org_status_empty", USER)).toEqual([]);
  });

  it("lists every repository with what it serves and its Generation status, by name", async () => {
    const shared = await insertRepo(db, {
      fullName: "acme/zeta",
      visibility: "public",
      orgs: [LIST_ORG],
    });
    await publishWiki(db, { repoId: shared, orgId: null });
    const own = await insertRepo(db, {
      fullName: "acme/Alpha",
      visibility: "private",
      orgs: [LIST_ORG],
    });
    await publishWiki(db, { repoId: own, orgId: LIST_ORG });
    const generating = await insertRepo(db, {
      fullName: "acme/middle",
      visibility: "public",
      orgs: [LIST_ORG],
    });
    const { runId } = await startGeneration(generating, { orgId: LIST_ORG });
    // In another Workspace only.
    await insertRepo(db, { fullName: "acme/elsewhere", visibility: "public", orgs: [ORG] });

    const repos = await listWorkspace(db, LIST_ORG, USER);

    expect(workspaceRepoList.parse({ repos })).toEqual({ repos });
    expect(repos.map((repo) => repo.fullName)).toEqual(["acme/Alpha", "acme/middle", "acme/zeta"]);
    const [alpha, middle, zeta] = repos;
    // The summary is the revision the wiki routes serve, field for field.
    expect(alpha).toMatchObject({ repoId: own, visibility: "private", status: "active" });
    expect(alpha?.wiki).toEqual(
      (await loadWikiView(db, { orgId: LIST_ORG, repoId: own }))?.revision,
    );
    expect(alpha?.wiki?.scope).toBe("org");
    expect(zeta?.wiki).toEqual(
      (await loadWikiView(db, { orgId: LIST_ORG, repoId: shared }))?.revision,
    );
    expect(zeta?.wiki?.scope).toBe("public");
    expect(middle).toMatchObject({ repoId: generating, wiki: null, defaultBranch: "main" });
    expect(middle?.generation.running).toMatchObject({ runId, phase: "preparing" });
    expect(zeta?.generation).toEqual({ running: null, lastFinished: null, lastNotice: null });
  });

  it("keeps a broken entry, with the wiki it still serves", async () => {
    const repoId = await insertRepo(db, {
      fullName: "acme/broken",
      visibility: "public",
      orgs: [LIST_ORG],
    });
    await publishWiki(db, { repoId, orgId: null });
    await withOrgContext(db, LIST_ORG, (tx) =>
      tx
        .update(workspaceRepos)
        .set({ status: "broken" })
        .where(and(eq(workspaceRepos.orgId, LIST_ORG), eq(workspaceRepos.repoId, repoId))),
    );

    const broken = (await listWorkspace(db, LIST_ORG, USER)).find((repo) => repo.repoId === repoId);
    expect(broken?.status).toBe("broken");
    expect(broken?.wiki?.scope).toBe("public");
  });
});
