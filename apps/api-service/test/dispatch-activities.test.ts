import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { parseWorkerConfig, type WorkerConfig } from "../src/config.js";
import { withOrgContext, type Db } from "../src/db/client.js";
import { notifications, repos, wikiRevisions, workspaceRepos } from "../src/db/schema.js";
import type { GithubClient, GithubRepoMetadata } from "../src/github/client.js";
import {
  createDispatchActivities,
  type DispatchItem,
} from "../src/temporal/dispatch-activities.js";
import { GENERATION_EXECUTION_TIMEOUT_MS } from "../src/temporal/client.js";
import { createRepoWithHistory } from "./helpers/git-fixture.js";
import { startGitHttpServer, type GitHttpServer } from "./helpers/git-http-server.js";
import { resetTestDb, seedOrganizations, seedUser, setupTestDb } from "./helpers/test-db.js";

const ORG = "org_dispatch";
const USER = "user_dispatch";
const COLLEAGUE = "user_dispatch_colleague";
const PLATFORM_INSTALLATION = "inst-platform";
const HOUR = 60 * 60 * 1000;
const WEEK = 7 * 24 * HOUR;
const PAST = new Date("2020-01-01T00:00:00Z");
const MINUTE = 60_000;

/** A due time put off by a few minutes: tried again at the next tick, behind the more overdue. */
function expectPutOff(due: Date | null): void {
  expect(due!.getTime()).toBeGreaterThan(Date.now() + 5 * MINUTE);
  expect(due!.getTime()).toBeLessThan(Date.now() + 15 * MINUTE);
}

let db: Db;
let close: () => Promise<void>;
let config: WorkerConfig;
let gitServer: GitHttpServer;
const fixtureDirs: string[] = [];
/** Where each repository's git URL points, by full name. */
const remotes = new Map<string, string>();
/** Every repository on this fake GitHub, by full name. */
const world = new Map<string, GithubRepoMetadata>();

/**
 * Answers as GitHub does for an installation with no grant: a public
 * repository's metadata, and nothing for a private or unknown one.
 */
const github: GithubClient = {
  getRepo: (_reader, owner, repo) => {
    const meta = world.get(`${owner}/${repo}`);
    return Promise.resolve(meta?.visibility === "public" ? meta : null);
  },
  getRepoAsInstallation: () => Promise.resolve(null),
  getUserByLogin: () => Promise.resolve(null),
  getInstallationAccount: () => Promise.resolve(null),
  mintInstallationToken: () =>
    Promise.reject(Object.assign(new Error("HttpError: Not Found"), { status: 404 })),
};

beforeAll(async () => {
  ({ db, close } = setupTestDb());
  await resetTestDb();
  await seedOrganizations([ORG]);
  await seedUser(USER, [ORG]);
  await seedUser(COLLEAGUE, [ORG]);
  // Nobody may read: every repository it serves answers 401, as GitHub does for a private one.
  gitServer = await startGitHttpServer(() => false);
  vi.stubEnv("no_proxy", "127.0.0.1");
  const defaults = parseWorkerConfig(process.env);
  config = { ...defaults, githubPlatformInstallationId: PLATFORM_INSTALLATION };
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await gitServer.close();
  for (const dir of fixtureDirs) rmSync(dir, { recursive: true, force: true });
  await close();
});

function activities(overrides: Partial<WorkerConfig> = {}) {
  return createDispatchActivities({
    db,
    config: { ...config, ...overrides },
    github,
    repoCache: { purgeRepo: () => Promise.resolve() },
    gitUrlFor: (fullName) => remotes.get(fullName) ?? "bogus://example.test/missing.git",
    random: () => 0,
  });
}

const readable = (_fullName: string, dir: string) => pathToFileURL(dir).toString();
const refused = (fullName: string, dir: string) => gitServer.serve(fullName, dir);

/**
 * A repository with two commits on GitHub, its row, and a revision of its
 * first commit published for the public wiki or for ORG. `head` is the second.
 */
async function repository(
  options: {
    visibility?: "public" | "private";
    url?: (fullName: string, dir: string) => string;
    meta?: Partial<GithubRepoMetadata>;
  } = {},
) {
  const visibility = options.visibility ?? "public";
  const fixture = createRepoWithHistory([{ "README.md": "# one\n" }, { "README.md": "# two\n" }]);
  fixtureDirs.push(fixture.dir);
  const fullName = `dispatch/${randomUUID()}`;
  const githubId = randomUUID();
  remotes.set(fullName, (options.url ?? readable)(fullName, fixture.dir));
  world.set(fullName, {
    githubId,
    fullName,
    visibility,
    defaultBranch: "main",
    sizeKb: 10,
    cloneUrl: `https://github.com/${fullName}.git`,
    description: null,
    language: null,
    stars: 0,
    ...options.meta,
  });
  const [repo] = await db
    .insert(repos)
    .values({ githubId, fullName, visibility, defaultBranch: "main" })
    .returning({ id: repos.id });
  return {
    repoId: repo!.id,
    fullName,
    served: fixture.shas[0]!,
    head: fixture.shas[fixture.shas.length - 1]!,
  };
}

async function publicWiki(options: Parameters<typeof repository>[0] = {}) {
  const repo = await repository(options);
  const [revision] = await withOrgContext(db, null, (tx) =>
    tx
      .insert(wikiRevisions)
      .values({
        repoId: repo.repoId,
        orgId: null,
        commitSha: repo.served,
        generatorVersion: "dispatch",
        status: "published",
        keySource: "platform",
      })
      .returning({ id: wikiRevisions.id }),
  );
  await db
    .update(repos)
    .set({ publishedRevisionId: revision!.id, refreshDueAt: PAST })
    .where(eq(repos.id, repo.repoId));
  const item: DispatchItem = { kind: "public", repoId: repo.repoId, intervalMs: WEEK };
  return { ...repo, item };
}

async function privateSchedule(options: Parameters<typeof repository>[0] = {}) {
  const repo = await repository({ visibility: "private", ...options });
  await withOrgContext(db, ORG, (tx) =>
    tx.insert(workspaceRepos).values({
      orgId: ORG,
      repoId: repo.repoId,
      addedBy: USER,
      refreshIntervalHours: 24,
      refreshDueAt: PAST,
    }),
  );
  const item: DispatchItem = {
    kind: "private",
    orgId: ORG,
    repoId: repo.repoId,
    intervalMs: 24 * HOUR,
  };
  return { ...repo, item };
}

async function publicRow(repoId: string) {
  const [row] = await db.select().from(repos).where(eq(repos.id, repoId));
  return row!;
}

async function entryRow(repoId: string) {
  const [row] = await withOrgContext(db, ORG, (tx) =>
    tx.select().from(workspaceRepos).where(eq(workspaceRepos.repoId, repoId)),
  );
  return row!;
}

async function noticesAbout(repoId: string) {
  return withOrgContext(db, ORG, (tx) =>
    tx
      .select({
        userId: notifications.userId,
        type: notifications.type,
        payload: notifications.payload,
      })
      .from(notifications)
      .where(sql`${notifications.payload} ->> 'repoId' = ${repoId}`)
      .orderBy(notifications.userId),
  );
}

describe("inspectDueItem, a public wiki", () => {
  it("records a check, and generates nothing, when the head is the one served", async () => {
    const wiki = await publicWiki();
    await db.update(repos).set({ lastCheckedHead: null }).where(eq(repos.id, wiki.repoId));
    const fixture = createRepoWithHistory([{ "README.md": "# only\n" }]);
    fixtureDirs.push(fixture.dir);
    remotes.set(wiki.fullName, pathToFileURL(fixture.dir).toString());
    await withOrgContext(db, null, (tx) =>
      tx
        .update(wikiRevisions)
        .set({ commitSha: fixture.shas[0]! })
        .where(eq(wikiRevisions.repoId, wiki.repoId)),
    );

    expect(await activities().inspectDueItem(wiki.item)).toEqual({ action: "done" });

    const row = await publicRow(wiki.repoId);
    expect(row.lastCheckedHead).toBe(fixture.shas[0]);
    expect(row.refreshDueAt!.getTime()).toBeGreaterThan(Date.now() + WEEK - HOUR);
  });

  it("asks for a Platform Generation of a moved head, under the Platform's id", async () => {
    const wiki = await publicWiki();

    expect(await activities().inspectDueItem(wiki.item)).toEqual({
      action: "generate",
      head: wiki.head,
      workflowId: `generate-wiki:platform:${wiki.repoId}`,
      input: { platform: true, repoId: wiki.repoId },
      executionTimeoutMs: GENERATION_EXECUTION_TIMEOUT_MS,
    });
  });

  it("defers a moved head once the scheduler's daily cap is reached, putting it off", async () => {
    const wiki = await publicWiki();
    const capped = activities({
      scheduledRefresh: { ...config.scheduledRefresh, dailyCapMicros: 0 },
    });

    expect(await capped.inspectDueItem(wiki.item)).toEqual({ action: "deferred" });
    expect((await publicRow(wiki.repoId)).lastCheckedHead).toBeNull();
    expectPutOff((await publicRow(wiki.repoId)).refreshDueAt);
  });

  it("only records a check when the name now belongs to another repository", async () => {
    const wiki = await publicWiki({ meta: { githubId: "someone-else" } });

    expect(await activities().inspectDueItem(wiki.item)).toEqual({ action: "done" });
    expect((await publicRow(wiki.repoId)).lastCheckedHead).toBe(wiki.head);
  });

  it("only records a check when there is no platform installation to read GitHub with", async () => {
    const wiki = await publicWiki();

    const done = await activities({ githubPlatformInstallationId: null }).inspectDueItem(wiki.item);

    expect(done).toEqual({ action: "done" });
    expect((await publicRow(wiki.repoId)).lastCheckedHead).toBe(wiki.head);
  });

  it("quarantines a repository that refuses an anonymous read", async () => {
    const wiki = await publicWiki({ url: refused });

    expect(await activities().inspectDueItem(wiki.item)).toEqual({ action: "done" });
    expect(await publicRow(wiki.repoId)).toMatchObject({ visibility: "private" });
  });

  it("defers a repository git cannot reach, putting it off", async () => {
    const wiki = await publicWiki({ url: () => "bogus://example.test/o/r.git" });

    expect(await activities().inspectDueItem(wiki.item)).toEqual({ action: "deferred" });
    expectPutOff((await publicRow(wiki.repoId)).refreshDueAt);
  });
});

describe("inspectDueItem, a private schedule", () => {
  it("asks for a scheduled Generation of a moved head, under the repository's usual id", async () => {
    const entry = await privateSchedule({ meta: { visibility: "public" } });

    expect(await activities().inspectDueItem(entry.item)).toEqual({
      action: "generate",
      head: entry.head,
      workflowId: `generate-wiki:${ORG}:${entry.repoId}`,
      input: { orgId: ORG, repoId: entry.repoId, trigger: "scheduled" },
      executionTimeoutMs: GENERATION_EXECUTION_TIMEOUT_MS,
    });
  });

  it("defers it once the Organization's daily quota is reached", async () => {
    const entry = await privateSchedule({ meta: { visibility: "public" } });
    const noQuota = activities({
      guardrails: { ...config.guardrails, maxGenerationsPerOrgPerDay: 0 },
    });

    expect(await noQuota.inspectDueItem(entry.item)).toEqual({ action: "deferred" });
    expect(await entryRow(entry.repoId)).toMatchObject({
      refreshPausedReason: null,
      lastCheckedHead: null,
    });
    expectPutOff((await entryRow(entry.repoId)).refreshDueAt);
  });

  it("pauses it when Clavis can no longer read the repository, telling every member once", async () => {
    const entry = await privateSchedule({ url: refused });

    expect(await activities().inspectDueItem(entry.item)).toEqual({ action: "done" });
    expect(await activities().inspectDueItem(entry.item)).toEqual({ action: "done" });

    expect(await entryRow(entry.repoId)).toMatchObject({
      refreshPausedReason: "source_unavailable",
    });
    expect(await noticesAbout(entry.repoId)).toEqual(
      [USER, COLLEAGUE].sort().map((userId) => ({
        userId,
        type: "refresh.schedule_paused",
        payload: {
          repoId: entry.repoId,
          repoFullName: entry.fullName,
          reason: "source_unavailable",
        },
      })),
    );
  });

  it("pauses it when the repository grew past the size Guardrail", async () => {
    const entry = await privateSchedule({ meta: { visibility: "public", sizeKb: 10 ** 9 } });

    expect(await activities().inspectDueItem(entry.item)).toEqual({ action: "done" });
    expect(await entryRow(entry.repoId)).toMatchObject({ refreshPausedReason: "repo_too_large" });
  });

  it("pauses it when its name now belongs to another repository", async () => {
    const entry = await privateSchedule({
      meta: { visibility: "public", githubId: "someone-else" },
    });

    expect(await activities().inspectDueItem(entry.item)).toEqual({ action: "done" });
    expect(await entryRow(entry.repoId)).toMatchObject({ refreshPausedReason: "repo_replaced" });
  });
});

describe("recordDispatchOutcome", () => {
  it("records a failed head, so the next tick checks it without generating again", async () => {
    const wiki = await publicWiki();
    const dispatch = activities();

    await dispatch.recordDispatchOutcome({
      item: wiki.item,
      head: wiki.head,
      outcome: "failed",
      revisionId: randomUUID(),
      failure: { kind: "system", reason: "validation_failed" },
    });
    expect(await publicRow(wiki.repoId)).toMatchObject({ lastFailedHead: wiki.head });

    await db.update(repos).set({ refreshDueAt: PAST }).where(eq(repos.id, wiki.repoId));
    expect(await dispatch.inspectDueItem(wiki.item)).toEqual({ action: "done" });
    expect((await publicRow(wiki.repoId)).refreshDueAt!.getTime()).toBeGreaterThan(Date.now());
  });

  it("records a failed head when the run ended without a result: what it spent is not known", async () => {
    const wiki = await publicWiki();
    await activities().recordDispatchOutcome({
      item: wiki.item,
      head: wiki.head,
      outcome: "failed",
      revisionId: null,
      failure: null,
    });
    expect(await publicRow(wiki.repoId)).toMatchObject({ lastFailedHead: wiki.head });
  });

  it("records a check when the run published or hit the cache", async () => {
    for (const outcome of ["published", "cache_hit"] as const) {
      const wiki = await publicWiki();
      await activities().recordDispatchOutcome({
        item: wiki.item,
        head: wiki.head,
        outcome,
        revisionId: randomUUID(),
        failure: null,
      });
      expect(await publicRow(wiki.repoId)).toMatchObject({
        lastCheckedHead: wiki.head,
        lastFailedHead: null,
      });
    }
  });

  it("puts off a head another run was already on: that run may publish an older one", async () => {
    for (const outcome of ["busy", "running"] as const) {
      const wiki = await publicWiki();
      await activities().recordDispatchOutcome({
        item: wiki.item,
        head: wiki.head,
        outcome,
        revisionId: null,
        failure: null,
      });
      expect(await publicRow(wiki.repoId)).toMatchObject({
        lastCheckedHead: null,
        lastFailedHead: null,
      });
      expectPutOff((await publicRow(wiki.repoId)).refreshDueAt);
    }
  });

  it("puts off a refusal for a daily limit, so a later tick tries again", async () => {
    const entry = await privateSchedule();
    await activities().recordDispatchOutcome({
      item: entry.item,
      head: entry.head,
      outcome: "failed",
      revisionId: null,
      failure: { kind: "user_fixable", reason: "private_wikis_budget_spent" },
    });
    expect(await entryRow(entry.repoId)).toMatchObject({
      lastCheckedHead: null,
      lastFailedHead: null,
    });
    expectPutOff((await entryRow(entry.repoId)).refreshDueAt);
  });

  it("puts off a run that failed before it started anything: it spent nothing", async () => {
    const wiki = await publicWiki();
    await activities().recordDispatchOutcome({
      item: wiki.item,
      head: wiki.head,
      outcome: "failed",
      revisionId: null,
      failure: { kind: "system", reason: "internal" },
    });
    expect(await publicRow(wiki.repoId)).toMatchObject({
      lastCheckedHead: null,
      lastFailedHead: null,
    });
    expectPutOff((await publicRow(wiki.repoId)).refreshDueAt);
  });

  it("records a failed head when the run was refused for a reason a member must fix", async () => {
    const entry = await privateSchedule();
    await activities().recordDispatchOutcome({
      item: entry.item,
      head: entry.head,
      outcome: "failed",
      revisionId: null,
      failure: { kind: "user_fixable", reason: "llm_invalid_key" },
    });
    expect(await entryRow(entry.repoId)).toMatchObject({ lastFailedHead: entry.head });
  });

  it("pauses a private schedule whose run lost access", async () => {
    const entry = await privateSchedule();
    await activities().recordDispatchOutcome({
      item: entry.item,
      head: entry.head,
      outcome: "failed",
      revisionId: null,
      failure: { kind: "user_fixable", reason: "source_unavailable" },
    });
    expect(await entryRow(entry.repoId)).toMatchObject({
      refreshPausedReason: "source_unavailable",
    });
  });
});

describe("deferDueItem", () => {
  it("puts off an item a tick could not inspect", async () => {
    const entry = await privateSchedule();
    await activities().deferDueItem(entry.item);
    expectPutOff((await entryRow(entry.repoId)).refreshDueAt);
  });
});

describe("listDueItems and sweepVisibility", () => {
  it("lists due items with how many may run at once", async () => {
    const wiki = await publicWiki();
    const plan = await activities().listDueItems();
    expect(plan.concurrency).toBe(config.scheduledRefresh.concurrency);
    expect(plan.items).toContainEqual(wiki.item);
  });

  it("quarantines the public wikis whose repository refuses an anonymous read", async () => {
    const wiki = await publicWiki({ url: refused });
    const swept = await activities().sweepVisibility();
    expect(swept.quarantined).toBeGreaterThanOrEqual(1);
    expect(await publicRow(wiki.repoId)).toMatchObject({ visibility: "private" });
  });
});
