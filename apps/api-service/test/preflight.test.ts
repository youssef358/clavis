import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApplicationFailure } from "@temporalio/activity";
import { and, asc, eq, sql } from "drizzle-orm";
import { EmptyRemoteError } from "../src/clone/git.js";
import { createRepoCache, type RepoCache } from "../src/clone/repo-cache.js";
import {
  parseWorkerConfig,
  type GuardrailConfig,
  type PlatformSpendConfig,
  type WorkerConfig,
} from "../src/config.js";
import { withOrgContext, type Db } from "../src/db/client.js";
import {
  generationRuns,
  notifications,
  platformRefreshRuns,
  repos,
  wikiRevisions,
  workspaceRepos,
} from "../src/db/schema.js";
import {
  FAILURE_TYPE,
  PUBLIC_WIKIS_QUOTA_MESSAGE,
  USER_FIXABLE_MESSAGES,
  type UserFixableReason,
} from "../src/generation/failures.js";
import type { GenerationJob, PreflightResult } from "../src/generation/job.js";
import { runPreflight, type PreflightDeps } from "../src/generation/preflight.js";
import {
  countRecentPublicRuns,
  countRecentRuns,
  finishRun,
  startRun,
  TIMED_OUT_FAILURE,
} from "../src/generation/runs.js";
import { generatorVersionFor } from "../src/generation/version.js";
import type { GithubClient, GithubRepoMetadata } from "../src/github/client.js";
import { recordInstallation } from "../src/github/installations.js";
import { deleteOrgLlmConfig, saveOrgLlmConfig } from "../src/llm/org-config.js";
import { orgPrivateWikiSpentMicros, publicWikiSpentMicros } from "../src/llm/spend.js";
import { claimRevision, publishRevision } from "../src/wiki/store.js";
import { createRepoWithHistory } from "./helpers/git-fixture.js";
import { startGitHttpServer, type GitHttpServer } from "./helpers/git-http-server.js";
import { resetTestDb, seedOrganizations, seedUser, setupTestDb } from "./helpers/test-db.js";

/** Installation inst-a (GitHub account acme) and inst-a2 (acme-labs); an LLM Configuration. */
const ORG_A = "org_preflight_a";
/** Installation inst-b (GitHub account beta); no LLM Configuration. */
const ORG_B = "org_preflight_b";
/** Installation inst-gone, which GitHub no longer knows: the App was uninstalled. */
const ORG_C = "org_preflight_c";
/** Used only by the quota test, so its run count is that test's alone. */
const ORG_QUOTA = "org_preflight_quota";
/** No installation; owns runs the execution timeout ended. */
const ORG_STALE = "org_preflight_stale";
/** Like ORG_STALE, for the timed-out quota test alone, so its run count is that test's. */
const ORG_STALE_QUOTA = "org_preflight_stale_quota";
/** Another tenant with a run the execution timeout ended, which no other Organization closes. */
const ORG_STALE_OTHER = "org_preflight_stale_other";
/** Each owns one test of the daily limits on Clavis's key, so its spend and runs are its own. */
const ORG_LIMITS_CAP = "org_preflight_limits_cap";
const ORG_LIMITS_PUBLIC = "org_preflight_limits_public";
const ORG_LIMITS_RETRY = "org_preflight_limits_retry";
const ORG_LIMITS_BOTH = "org_preflight_limits_both";
/** Installation inst-budget (GitHub account budget); no LLM Configuration. */
const ORG_LIMITS_BUDGET = "org_preflight_limits_budget";
/** Another tenant whose private wikis on Clavis's key are not ORG_LIMITS_BUDGET's spend. */
const ORG_LIMITS_OTHER = "org_preflight_limits_other";
const USER = "user_preflight";
/** Another member of ORG_A, who asked for a Generation while one was running. */
const COLLEAGUE = "user_preflight_colleague";
const ORG_MODEL = "anthropic/claude-haiku-5.5";

let db: Db;
let closeDb: () => Promise<void>;
let config: WorkerConfig;
let repoCache: RepoCache;
let scratch: string;
let gitServer: GitHttpServer;

/** Every repository on this fake GitHub, by full name. */
const world = new Map<string, GithubRepoMetadata>();
/** The repositories each installation was granted. */
const grants = new Map<string, Set<string>>([
  ["inst-a", new Set()],
  ["inst-a2", new Set()],
  ["inst-b", new Set()],
  ["inst-budget", new Set()],
]);
/** The GitHub account each installation belongs to. */
const logins = new Map([
  ["inst-a", "acme"],
  ["inst-a2", "acme-labs"],
  ["inst-b", "beta"],
  ["inst-budget", "budget"],
]);
/** fullName -> the git URL standing in for https://github.com/<fullName>.git. */
const remotes = new Map<string, string>();
/** Fixture repositories this file created, removed after the last test. */
const fixtureDirs: string[] = [];
/** Installation ids a token was minted for, in order. */
const minted: string[] = [];

const tokenOf = (installationId: string) => `ghs_${installationId}`;

function granted(installationId: string, fullName: string): boolean {
  return grants.get(installationId)?.has(fullName) ?? false;
}

/**
 * Behaves like GitHub, as the real client in src/github/app.ts reports it
 * (github-client.test.ts pins each of these against GitHub's responses). An
 * installation token reads any public repository and the private ones it was
 * granted; a repository it may not see, and any repository through an
 * installation GitHub no longer knows, is null. Minting a token for an unknown
 * installation is GitHub's 404, which the real client throws.
 */
const github: GithubClient = {
  getRepo: (_reader, owner, repo) => {
    const meta = world.get(`${owner}/${repo}`);
    return Promise.resolve(meta?.visibility === "public" ? meta : null);
  },
  getRepoAsInstallation: (installationId, owner, repo) => {
    if (!grants.has(installationId)) return Promise.resolve(null);
    const fullName = `${owner}/${repo}`;
    const meta = world.get(fullName);
    if (meta === undefined) return Promise.resolve(null);
    const visible = meta.visibility === "public" || granted(installationId, fullName);
    return Promise.resolve(visible ? meta : null);
  },
  getUserByLogin: () => Promise.resolve(null),
  getInstallationAccount: (installationId) => {
    const login = logins.get(installationId);
    return Promise.resolve(login === undefined ? null : { login });
  },
  mintInstallationToken: (installationId) => {
    if (!grants.has(installationId)) {
      return Promise.reject(Object.assign(new Error("HttpError: Not Found"), { status: 404 }));
    }
    minted.push(installationId);
    return Promise.resolve(tokenOf(installationId));
  },
};

/** A name nothing serves: git cannot read it, anonymously or not. */
const gitUrlFor = (fullName: string): string =>
  remotes.get(fullName) ?? pathToFileURL(join(scratch, "missing", fullName)).toString();

function deps(
  guardrails: Partial<GuardrailConfig> = {},
  platformSpend: Partial<PlatformSpendConfig> = {},
): PreflightDeps {
  return {
    db,
    github,
    gitUrlFor,
    repoCache,
    config: {
      ...config,
      guardrails: { ...config.guardrails, ...guardrails },
      llm: { ...config.llm, platformSpend: { ...config.llm.platformSpend, ...platformSpend } },
    },
  };
}

function inputFor(orgId: string, repoId: string, runId: string = randomUUID()) {
  return {
    orgId,
    repoId,
    trigger: "refresh" as const,
    userId: USER,
    workflowId: `generate-wiki:${orgId}:${repoId}`,
    runId,
  };
}

function metaOf(githubId: string, fullName: string, visibility: "public" | "private") {
  return {
    githubId,
    fullName,
    visibility,
    defaultBranch: "main",
    sizeKb: 1,
    cloneUrl: `https://github.com/${fullName}.git`,
    description: null,
    language: null,
    stars: 0,
  };
}

/** A fixture repository, removed after the last test. */
function repoWithHistory(commits: Array<Record<string, string>>) {
  const fixture = createRepoWithHistory(commits);
  fixtureDirs.push(fixture.dir);
  return fixture;
}

/** A public repository: anyone can read its file:// fixture. */
function publishOnGithub(githubId: string, fullName: string) {
  const fixture = repoWithHistory([{ "README.md": "# one\n" }, { "README.md": "# two\n" }]);
  world.set(fullName, metaOf(githubId, fullName, "public"));
  remotes.set(fullName, fixture.url);
  return fixture;
}

/** The repository turns private: git answers 401 to anything but a granted token. */
function makePrivate(githubId: string, fullName: string, dir: string): void {
  world.set(fullName, metaOf(githubId, fullName, "private"));
  remotes.set(fullName, gitServer.serve(fullName, dir));
}

/** A private repository from the start. */
function privateOnGithub(githubId: string, fullName: string) {
  const fixture = repoWithHistory([{ "README.md": "# secret\n" }]);
  makePrivate(githubId, fullName, fixture.dir);
  return fixture;
}

/** Adds the repository to an Organization's Workspace, as add-repo does. */
async function addToWorkspace(
  orgId: string,
  repo: { githubId: string; fullName: string; visibility: "public" | "private" },
  defaultBranch = "main",
): Promise<string> {
  const [row] = await db
    .insert(repos)
    .values({ ...repo, defaultBranch })
    .returning({ id: repos.id });
  const repoId = row!.id;
  await withOrgContext(db, orgId, (tx) =>
    tx.insert(workspaceRepos).values({ orgId, repoId, addedBy: USER }),
  );
  return repoId;
}

function jobOf(result: PreflightResult): GenerationJob {
  if (result.kind !== "generate") throw new Error(`expected a job, got ${result.kind}`);
  return result.job;
}

/** What the publish activity does once the pages are written. */
async function publish(job: GenerationJob): Promise<void> {
  await publishRevision(db, {
    revisionId: job.revisionId,
    orgId: job.revisionOrgId,
    claimant: job.claimant,
    repoId: job.repoId,
    keepSlugs: [],
    modelUsed: job.model.modelId,
  });
}

/** What preflight rejected with, which must be an ApplicationFailure. */
async function failureOf(attempt: Promise<unknown>): Promise<ApplicationFailure> {
  const error = await attempt.then(
    () => null,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(ApplicationFailure);
  return error as ApplicationFailure;
}

function expectUserFixable(failure: ApplicationFailure, reason: UserFixableReason): void {
  expect(failure.type).toBe(FAILURE_TYPE.userFixable);
  expect(failure.nonRetryable).toBe(true);
  expect(failure.details).toEqual([{ reason }]);
  expect(failure.message).toBe(USER_FIXABLE_MESSAGES[reason]);
}

async function repoRow(repoId: string) {
  const [row] = await db
    .select({
      visibility: repos.visibility,
      defaultBranch: repos.defaultBranch,
      publishedRevisionId: repos.publishedRevisionId,
    })
    .from(repos)
    .where(eq(repos.id, repoId));
  return row;
}

async function workspaceStatus(orgId: string, repoId: string): Promise<string | undefined> {
  const [row] = await withOrgContext(db, orgId, (tx) =>
    tx
      .select({ status: workspaceRepos.status })
      .from(workspaceRepos)
      .where(and(eq(workspaceRepos.orgId, orgId), eq(workspaceRepos.repoId, repoId))),
  );
  return row?.status;
}

/** The revisions `orgId` can see for the repository: its own and every public one. */
function revisionsOf(orgId: string, repoId: string) {
  return withOrgContext(db, orgId, (tx) =>
    tx
      .select({
        id: wikiRevisions.id,
        orgId: wikiRevisions.orgId,
        status: wikiRevisions.status,
        claimedBy: wikiRevisions.claimedBy,
        commitSha: wikiRevisions.commitSha,
      })
      .from(wikiRevisions)
      .where(eq(wikiRevisions.repoId, repoId))
      .orderBy(asc(wikiRevisions.createdAt)),
  );
}

/** Whose key the revision was claimed on, as `orgId` reads it. */
async function keySourceOf(orgId: string, revisionId: string): Promise<string | null | undefined> {
  const [row] = await withOrgContext(db, orgId, (tx) =>
    tx
      .select({ keySource: wikiRevisions.keySource })
      .from(wikiRevisions)
      .where(eq(wikiRevisions.id, revisionId)),
  );
  return row?.keySource;
}

function runsOf(orgId: string, repoId: string) {
  return withOrgContext(db, orgId, (tx) =>
    tx
      .select({
        id: generationRuns.id,
        status: generationRuns.status,
        workflowId: generationRuns.workflowId,
        revisionId: generationRuns.revisionId,
      })
      .from(generationRuns)
      .where(eq(generationRuns.repoId, repoId))
      .orderBy(asc(generationRuns.createdAt)),
  );
}

function notificationsOf(orgId: string, repoId: string) {
  return withOrgContext(db, orgId, (tx) =>
    tx
      .select({ type: notifications.type, payload: notifications.payload })
      .from(notifications)
      .where(sql`${notifications.payload} ->> 'repoId' = ${repoId}`),
  );
}

/** The members notified about the repository, oldest notification first. */
async function notifiedMembers(orgId: string, repoId: string): Promise<string[]> {
  const rows = await withOrgContext(db, orgId, (tx) =>
    tx
      .select({ userId: notifications.userId })
      .from(notifications)
      .where(sql`${notifications.payload} ->> 'repoId' = ${repoId}`)
      .orderBy(asc(notifications.createdAt), asc(notifications.id)),
  );
  return rows.map((row) => row.userId);
}

beforeAll(async () => {
  ({ db, close: closeDb } = setupTestDb());
  await resetTestDb();
  await seedOrganizations([
    ORG_A,
    ORG_B,
    ORG_C,
    ORG_QUOTA,
    ORG_STALE,
    ORG_STALE_QUOTA,
    ORG_STALE_OTHER,
    ORG_LIMITS_CAP,
    ORG_LIMITS_PUBLIC,
    ORG_LIMITS_RETRY,
    ORG_LIMITS_BOTH,
    ORG_LIMITS_BUDGET,
    ORG_LIMITS_OTHER,
  ]);
  await seedUser(USER, [ORG_A]);
  await seedUser(COLLEAGUE, [ORG_A]);
  scratch = mkdtempSync(join(tmpdir(), "clavis-preflight-"));
  repoCache = createRepoCache({ rootDir: join(scratch, "cache") });
  gitServer = await startGitHttpServer((fullName, password) =>
    [...grants].some(([id, names]) => password === tokenOf(id) && names.has(fullName)),
  );
  const defaults = parseWorkerConfig(process.env);
  config = {
    ...defaults,
    repoCache: { ...defaults.repoCache, rootDir: join(scratch, "cache") },
    // ORG_A generates many public wikis across this file; the tests of that limit set their own.
    guardrails: { ...defaults.guardrails, maxPublicWikisPerOrgPerDay: 1_000 },
  };
  await recordInstallation(db, { orgId: ORG_A, installationId: "inst-a", accountLogin: "acme" });
  await recordInstallation(db, {
    orgId: ORG_A,
    installationId: "inst-a2",
    accountLogin: "acme-labs",
  });
  await recordInstallation(db, { orgId: ORG_B, installationId: "inst-b", accountLogin: "beta" });
  await recordInstallation(db, {
    orgId: ORG_C,
    installationId: "inst-gone",
    accountLogin: "gamma",
  });
  await recordInstallation(db, {
    orgId: ORG_LIMITS_BUDGET,
    installationId: "inst-budget",
    accountLogin: "budget",
  });
  await saveOrgLlmConfig(db, config.llm.masterKey, {
    orgId: ORG_A,
    model: ORG_MODEL,
    apiKey: "sk-or-v1-org-a",
  });
});

afterAll(async () => {
  await gitServer?.close();
  await closeDb?.();
  for (const dir of [scratch, ...fixtureDirs]) {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

beforeEach(() => {
  // git talks to the local git HTTP server, and a proxy configured on the
  // machine must not route it away (as in git.test.ts). libcurl reads the
  // lowercase name before NO_PROXY; Windows treats the two as one variable,
  // so stubbing both there would leave it set after unstubAllEnvs.
  vi.stubEnv("no_proxy", "127.0.0.1");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("runPreflight — public repositories", () => {
  it("claims a public revision on the Platform Key and starts a run", async () => {
    const fixture = publishOnGithub("1001", "acme/lib");
    // Stored before the default branch was renamed: preflight refreshes it.
    const repoId = await addToWorkspace(
      ORG_A,
      { githubId: "1001", fullName: "acme/lib", visibility: "public" },
      "master",
    );
    const input = inputFor(ORG_A, repoId);
    minted.length = 0;

    const job = jobOf(await runPreflight(deps(), input));

    const claimant = `${input.workflowId}/${input.runId}`;
    expect(job).toEqual({
      orgId: ORG_A,
      repoId,
      repoFullName: "acme/lib",
      userId: USER,
      trigger: "refresh",
      revisionId: expect.any(String) as unknown,
      revisionOrgId: null,
      claimant,
      runId: expect.any(String) as unknown,
      commitSha: fixture.shas[1],
      cloneUrl: fixture.url,
      installationId: null,
      model: { provider: "openrouter", modelId: config.llm.platform.model, keySource: "platform" },
      generatorVersion: generatorVersionFor("openrouter", config.llm.platform.model),
      pageConcurrency: config.generation.pageConcurrency,
    });
    expect(await revisionsOf(ORG_A, repoId)).toEqual([
      {
        id: job.revisionId,
        orgId: null,
        status: "generating",
        claimedBy: claimant,
        commitSha: fixture.shas[1],
      },
    ]);
    expect(await keySourceOf(ORG_A, job.revisionId)).toBe("platform");
    expect(await runsOf(ORG_A, repoId)).toEqual([
      { id: job.runId, status: "running", workflowId: claimant, revisionId: job.revisionId },
    ]);
    expect(await repoRow(repoId)).toMatchObject({ visibility: "public", defaultBranch: "main" });
    expect(await workspaceStatus(ORG_A, repoId)).toBe("active");
    expect(minted).toEqual([]);
  });

  it("lets a retried preflight keep its claim and its run, even at the quota limit", async () => {
    publishOnGithub("1002", "acme/retry");
    const repoId = await addToWorkspace(ORG_A, {
      githubId: "1002",
      fullName: "acme/retry",
      visibility: "public",
    });
    const input = inputFor(ORG_A, repoId);
    // Room for exactly one more run: the one this execution starts.
    const limited = deps({ maxGenerationsPerOrgPerDay: (await countRecentRuns(db, ORG_A)) + 1 });

    const first = jobOf(await runPreflight(limited, input));
    // Temporal retries the activity after the run was recorded.
    const retried = jobOf(await runPreflight(limited, input));

    expect(retried.revisionId).toBe(first.revisionId);
    expect(retried.runId).toBe(first.runId);
    expect(await runsOf(ORG_A, repoId)).toHaveLength(1);
  });

  it("short-circuits a published identity as a free cache hit: linked, recorded and notified", async () => {
    publishOnGithub("1003", "acme/cached");
    const repoId = await addToWorkspace(ORG_A, {
      githubId: "1003",
      fullName: "acme/cached",
      visibility: "public",
    });
    const job = jobOf(await runPreflight(deps(), inputFor(ORG_A, repoId)));
    await publish(job);
    await finishRun(db, { orgId: ORG_A, runId: job.runId, status: "succeeded", revisionId: null });
    // Another commit was published since; the head is back at this one.
    await db.update(repos).set({ publishedRevisionId: null }).where(eq(repos.id, repoId));
    const used = await countRecentRuns(db, ORG_A);

    // No quota left at all: a cache hit never consults it.
    const result = await runPreflight(
      deps({ maxGenerationsPerOrgPerDay: 0 }),
      inputFor(ORG_A, repoId),
    );

    expect(result).toEqual({ kind: "cache_hit", revisionId: job.revisionId });
    expect((await repoRow(repoId))?.publishedRevisionId).toBe(job.revisionId);
    expect((await runsOf(ORG_A, repoId)).map((run) => run.status)).toEqual([
      "succeeded",
      "cache_hit",
    ]);
    expect(await countRecentRuns(db, ORG_A)).toBe(used);
    expect(await notificationsOf(ORG_A, repoId)).toEqual([
      {
        type: "generation.succeeded",
        payload: {
          repoId,
          repoFullName: "acme/cached",
          revisionId: job.revisionId,
          outcome: "cache_hit",
          failure: null,
        },
      },
    ]);
  });

  it("tells every member who asked about a cache hit, once each", async () => {
    publishOnGithub("1013", "acme/cached-for-two");
    const repoId = await addToWorkspace(ORG_A, {
      githubId: "1013",
      fullName: "acme/cached-for-two",
      visibility: "public",
    });
    const job = jobOf(await runPreflight(deps(), inputFor(ORG_A, repoId)));
    await publish(job);
    await finishRun(db, { orgId: ORG_A, runId: job.runId, status: "succeeded", revisionId: null });

    // The queue's fresh run: the member who asked first, then the others.
    const result = await runPreflight(deps(), {
      ...inputFor(ORG_A, repoId),
      requestedBy: [COLLEAGUE, USER],
    });

    expect(result).toEqual({ kind: "cache_hit", revisionId: job.revisionId });
    expect(await notifiedMembers(ORG_A, repoId)).toEqual([USER, COLLEAGUE]);
  });

  it("ends a retried attempt's run as a cache hit when the head moved to a published commit", async () => {
    const published = publishOnGithub("1007", "acme/moved");
    const repoId = await addToWorkspace(ORG_A, {
      githubId: "1007",
      fullName: "acme/moved",
      visibility: "public",
    });
    const earlier = jobOf(await runPreflight(deps(), inputFor(ORG_A, repoId)));
    await publish(earlier);
    // A push: this execution's first attempt claims the new head and starts its run…
    const pushed = repoWithHistory([{ "README.md": "# pushed\n" }]);
    remotes.set("acme/moved", pushed.url);
    const input = inputFor(ORG_A, repoId);
    const attempt = jobOf(await runPreflight(deps(), input));
    // …then the push is reverted before Temporal retries the activity.
    remotes.set("acme/moved", published.url);

    const retried = await runPreflight(deps(), input);

    expect(retried).toEqual({ kind: "cache_hit", revisionId: earlier.revisionId });
    const runs = await runsOf(ORG_A, repoId);
    expect(runs).toHaveLength(2);
    expect(runs.find((run) => run.id === attempt.runId)).toMatchObject({
      status: "cache_hit",
      revisionId: earlier.revisionId,
    });
  });

  it("reports busy while another run holds a live lease on the revision", async () => {
    const fixture = publishOnGithub("1004", "acme/busy");
    const repoId = await addToWorkspace(ORG_A, {
      githubId: "1004",
      fullName: "acme/busy",
      visibility: "public",
    });
    const other = "generate-wiki:org_other:repo/other-run";
    await claimRevision(
      db,
      {
        repoId,
        orgId: null,
        commitSha: fixture.shas[1]!,
        generatorVersion: generatorVersionFor("openrouter", config.llm.platform.model),
      },
      other,
      "platform",
    );

    expect(await runPreflight(deps(), inputFor(ORG_A, repoId))).toEqual({ kind: "busy" });
    expect(await runsOf(ORG_A, repoId)).toEqual([]);
    expect((await revisionsOf(ORG_A, repoId)).map((r) => r.claimedBy)).toEqual([other]);
  });

  it("refuses a run over the daily quota before claiming anything; cache hits do not count", async () => {
    publishOnGithub("1005", "quota/lib");
    const repoId = await addToWorkspace(ORG_QUOTA, {
      githubId: "1005",
      fullName: "quota/lib",
      visibility: "public",
    });
    const earlier = {
      orgId: ORG_QUOTA,
      repoId,
      trigger: "add" as const,
      triggeredBy: USER,
      revisionId: null,
    };
    for (let i = 0; i < 3; i += 1) {
      await startRun(db, { ...earlier, workflowId: `hit-${i}`, status: "cache_hit" });
    }
    const failedRun = await startRun(db, { ...earlier, workflowId: "spent", status: "running" });
    await finishRun(db, { orgId: ORG_QUOTA, runId: failedRun, status: "failed", revisionId: null });
    expect(await countRecentRuns(db, ORG_QUOTA)).toBe(1);

    const refused = await failureOf(
      runPreflight(deps({ maxGenerationsPerOrgPerDay: 1 }), inputFor(ORG_QUOTA, repoId)),
    );

    expectUserFixable(refused, "quota_exceeded");
    expect(refused.cause?.message).toBe("1 of 1 generations used in the last 24 hours");
    expect(await revisionsOf(ORG_QUOTA, repoId)).toEqual([]);
    expect(await runsOf(ORG_QUOTA, repoId)).toHaveLength(4);
    // The three cache hits left room under a limit of two.
    const job = jobOf(
      await runPreflight(deps({ maxGenerationsPerOrgPerDay: 2 }), inputFor(ORG_QUOTA, repoId)),
    );
    expect(job.revisionOrgId).toBeNull();
  });

  it("rejects a repository outside the org's workspace as NotInWorkspace", async () => {
    publishOnGithub("1006", "acme/elsewhere");
    const repoId = await addToWorkspace(ORG_A, {
      githubId: "1006",
      fullName: "acme/elsewhere",
      visibility: "public",
    });

    for (const input of [inputFor(ORG_B, repoId), inputFor(ORG_A, randomUUID())]) {
      const failure = await failureOf(runPreflight(deps(), input));
      expect(failure.type).toBe(FAILURE_TYPE.notInWorkspace);
      expect(failure.nonRetryable).toBe(true);
    }
    expect(await runsOf(ORG_B, repoId)).toEqual([]);
  });

  it("fails user-fixable on a repository nobody has pushed to, public or private", async () => {
    const empty = repoWithHistory([]);
    world.set("acme/empty", metaOf("1008", "acme/empty", "public"));
    remotes.set("acme/empty", empty.url);
    const emptySecret = repoWithHistory([]);
    makePrivate("2006", "acme/empty-secret", emptySecret.dir);
    grants.get("inst-a")!.add("acme/empty-secret");

    for (const repo of [
      { githubId: "1008", fullName: "acme/empty", visibility: "public" as const },
      { githubId: "2006", fullName: "acme/empty-secret", visibility: "private" as const },
    ]) {
      const repoId = await addToWorkspace(ORG_A, repo);
      minted.length = 0;

      const failure = await failureOf(runPreflight(deps(), inputFor(ORG_A, repoId)));

      // Retrying cannot help, a first push does; the cause is what git saw.
      expectUserFixable(failure, "empty_repository");
      expect(failure.cause).toBeInstanceOf(EmptyRemoteError);
      // The private one was read through the org's installation before git found it empty.
      expect(minted).toEqual(repo.visibility === "private" ? ["inst-a"] : []);
      expect(await revisionsOf(ORG_A, repoId)).toEqual([]);
      expect(await runsOf(ORG_A, repoId)).toEqual([]);
    }
  });

  it("pins the Platform Key's provider on the job and in its Generator Version", async () => {
    publishOnGithub("1077", "acme/dev-only");
    const repoId = await addToWorkspace(ORG_A, {
      githubId: "1077",
      fullName: "acme/dev-only",
      visibility: "public",
    });
    const platform = {
      provider: "bedrock",
      model: "zai.glm-4.7-flash",
      apiKey: "bedrock-test-key",
      region: "eu-north-1",
    } as const;
    const onBedrock = { ...deps(), config: { ...config, llm: { ...config.llm, platform } } };

    const job = jobOf(await runPreflight(onBedrock, inputFor(ORG_A, repoId)));

    expect(job.model).toEqual({
      provider: "bedrock",
      modelId: "zai.glm-4.7-flash",
      keySource: "platform",
    });
    expect(job.generatorVersion).toBe(generatorVersionFor("bedrock", "zai.glm-4.7-flash"));
    // The job travels through workflow history: the key never does.
    expect(JSON.stringify(job)).not.toContain("bedrock-test-key");
  });
});

describe("runPreflight — private repositories", () => {
  it("generates through the org's own installation, on its LLM Configuration", async () => {
    const fixture = privateOnGithub("2001", "acme/secret");
    grants.get("inst-a")!.add("acme/secret");
    const repoId = await addToWorkspace(ORG_A, {
      githubId: "2001",
      fullName: "acme/secret",
      visibility: "private",
    });
    minted.length = 0;

    const result = await runPreflight(deps(), inputFor(ORG_A, repoId));

    const job = jobOf(result);
    expect(job).toMatchObject({
      revisionOrgId: ORG_A,
      installationId: "inst-a",
      commitSha: fixture.shas[0],
      cloneUrl: gitUrlFor("acme/secret"),
      model: { provider: "openrouter", modelId: ORG_MODEL, keySource: "org", orgId: ORG_A },
      generatorVersion: generatorVersionFor("openrouter", ORG_MODEL),
    });
    expect((await revisionsOf(ORG_A, repoId)).map((r) => r.orgId)).toEqual([ORG_A]);
    expect(await keySourceOf(ORG_A, job.revisionId)).toBe("org");
    // One token, minted to read the head — and never part of what preflight returns,
    // which travels through workflow history, where no token may go.
    expect(minted).toEqual(["inst-a"]);
    expect(JSON.stringify(result)).not.toContain("ghs_");
    expect(JSON.stringify(result)).not.toContain("sk-or-v1");
  });

  it("generates on Clavis's key when the org has no LLM Configuration, and records it", async () => {
    const fixture = privateOnGithub("2002", "beta/notes");
    grants.get("inst-b")!.add("beta/notes");
    const repoId = await addToWorkspace(ORG_B, {
      githubId: "2002",
      fullName: "beta/notes",
      visibility: "private",
    });
    const { provider, model, apiKey } = config.llm.platform;

    const result = await runPreflight(deps(), inputFor(ORG_B, repoId));

    const job = jobOf(result);
    expect(job).toMatchObject({
      revisionOrgId: ORG_B,
      installationId: "inst-b",
      commitSha: fixture.shas[0],
      model: { provider, modelId: model, keySource: "platform" },
      generatorVersion: generatorVersionFor(provider, model),
    });
    expect(job.model).not.toHaveProperty("orgId");
    expect(await revisionsOf(ORG_B, repoId)).toEqual([
      {
        id: job.revisionId,
        orgId: ORG_B,
        status: "generating",
        claimedBy: job.claimant,
        commitSha: fixture.shas[0],
      },
    ]);
    expect(await keySourceOf(ORG_B, job.revisionId)).toBe("platform");
    expect(await runsOf(ORG_B, repoId)).toEqual([
      { id: job.runId, status: "running", workflowId: job.claimant, revisionId: job.revisionId },
    ]);
    // The key is read again where the model is called: it never travels with the job.
    expect(JSON.stringify(result)).not.toContain(apiKey);
  });

  it("generates the next Refresh on the org's own key once it saves one", async () => {
    const fixture = privateOnGithub("2020", "beta/switch");
    grants.get("inst-b")!.add("beta/switch");
    const repoId = await addToWorkspace(ORG_B, {
      githubId: "2020",
      fullName: "beta/switch",
      visibility: "private",
    });
    const onClavis = jobOf(await runPreflight(deps(), inputFor(ORG_B, repoId)));
    await publish(onClavis);
    await saveOrgLlmConfig(db, config.llm.masterKey, {
      orgId: ORG_B,
      model: ORG_MODEL,
      apiKey: "sk-or-v1-org-b",
    });
    try {
      const onOwnKey = jobOf(await runPreflight(deps(), inputFor(ORG_B, repoId)));

      // Another model, so another Generator Version: the wiki Clavis's key wrote is no cache hit.
      expect(onOwnKey).toMatchObject({
        commitSha: fixture.shas[0],
        model: { provider: "openrouter", modelId: ORG_MODEL, keySource: "org", orgId: ORG_B },
        generatorVersion: generatorVersionFor("openrouter", ORG_MODEL),
      });
      expect(onOwnKey.revisionId).not.toBe(onClavis.revisionId);
      expect(await keySourceOf(ORG_B, onClavis.revisionId)).toBe("platform");
      expect(await keySourceOf(ORG_B, onOwnKey.revisionId)).toBe("org");
    } finally {
      await deleteOrgLlmConfig(db, ORG_B);
    }
  });

  it("ignores an installation that answers for another repository under the same name", async () => {
    const fixture = privateOnGithub("2999", "acme/renamed");
    grants.get("inst-a")!.add("acme/renamed");
    // The Workspace entry is GitHub repository 2003. It was renamed away, and
    // repository 2999 now holds its old name.
    const repoId = await addToWorkspace(ORG_A, {
      githubId: "2003",
      fullName: "acme/renamed",
      visibility: "private",
    });
    // A checkout an earlier generation left in the cache.
    const checkout = await repoCache.ensureCheckout({
      repoId,
      commitSha: fixture.shas[0]!,
      cloneUrl: gitUrlFor("acme/renamed"),
      getToken: () => Promise.resolve(tokenOf("inst-a")),
    });
    minted.length = 0;

    const failure = await failureOf(runPreflight(deps(), inputFor(ORG_A, repoId)));

    expectUserFixable(failure, "source_unavailable");
    expect(failure.cause?.message).toContain("GitHub repository 2003");
    expect(minted).toEqual([]);
    expect(await workspaceStatus(ORG_A, repoId)).toBe("broken");
    expect((await repoRow(repoId))?.visibility).toBe("private");
    // Source this entry can no longer prove it may read does not stay on disk.
    expect(existsSync(checkout)).toBe(false);
  });

  it("reads an App that was uninstalled as lost access, not as a transient error", async () => {
    privateOnGithub("2005", "gamma/internal");
    const repoId = await addToWorkspace(ORG_C, {
      githubId: "2005",
      fullName: "gamma/internal",
      visibility: "private",
    });
    minted.length = 0;

    const failure = await failureOf(runPreflight(deps(), inputFor(ORG_C, repoId)));

    expectUserFixable(failure, "source_unavailable");
    expect(minted).toEqual([]);
    expect(await workspaceStatus(ORG_C, repoId)).toBe("broken");
  });

  it("serves an unchanged private repository from its own published revision", async () => {
    privateOnGithub("2004", "acme/vault");
    grants.get("inst-a")!.add("acme/vault");
    const repoId = await addToWorkspace(ORG_A, {
      githubId: "2004",
      fullName: "acme/vault",
      visibility: "private",
    });
    const job = jobOf(await runPreflight(deps(), inputFor(ORG_A, repoId)));
    await publish(job);
    // The Organization's pointer has moved to another commit since.
    const entry = and(eq(workspaceRepos.orgId, ORG_A), eq(workspaceRepos.repoId, repoId));
    await withOrgContext(db, ORG_A, (tx) =>
      tx.update(workspaceRepos).set({ publishedRevisionId: null }).where(entry),
    );

    // No quota left: a cache hit never consults it.
    const result = await runPreflight(
      deps({ maxGenerationsPerOrgPerDay: 0 }),
      inputFor(ORG_A, repoId),
    );

    expect(result).toEqual({ kind: "cache_hit", revisionId: job.revisionId });
    const [pointer] = await withOrgContext(db, ORG_A, (tx) =>
      tx
        .select({ revisionId: workspaceRepos.publishedRevisionId })
        .from(workspaceRepos)
        .where(entry),
    );
    expect(pointer?.revisionId).toBe(job.revisionId);
    // A private revision never moves the shared pointer.
    expect((await repoRow(repoId))?.publishedRevisionId).toBeNull();
    expect((await runsOf(ORG_A, repoId)).map((run) => run.status)).toEqual([
      "running",
      "cache_hit",
    ]);
  });
});

describe("runPreflight — visibility flips and revoked access", () => {
  it("quarantines the public wiki and purges the checkouts as the repository turns private, then restores the wiki", async () => {
    const fixture = publishOnGithub("3001", "acme/flip");
    const repoId = await addToWorkspace(ORG_A, {
      githubId: "3001",
      fullName: "acme/flip",
      visibility: "public",
    });
    const publicJob = jobOf(await runPreflight(deps(), inputFor(ORG_A, repoId)));
    await publish(publicJob);
    const checkout = await repoCache.ensureCheckout({
      repoId,
      commitSha: publicJob.commitSha,
      cloneUrl: publicJob.cloneUrl,
      getToken: () => Promise.resolve(null),
    });
    // Still public: a free cache hit, and the checkout stays.
    expect(await runPreflight(deps(), inputFor(ORG_A, repoId))).toEqual({
      kind: "cache_hit",
      revisionId: publicJob.revisionId,
    });
    expect(existsSync(checkout)).toBe(true);

    // Private now, and the org's installation was granted it.
    makePrivate("3001", "acme/flip", fixture.dir);
    grants.get("inst-a")!.add("acme/flip");
    const privateJob = jobOf(await runPreflight(deps(), inputFor(ORG_A, repoId)));

    expect(privateJob).toMatchObject({ revisionOrgId: ORG_A, installationId: "inst-a" });
    expect((await repoRow(repoId))?.visibility).toBe("private");
    const quarantined = await revisionsOf(ORG_A, repoId);
    expect(quarantined.find((r) => r.id === publicJob.revisionId)?.status).toBe("quarantined");
    // It has just turned private: its checkouts go, so the cache keeps no source that its
    // readers may no longer read.
    expect(existsSync(checkout)).toBe(false);

    // Public again: the same commit's public wiki comes back as a cache hit.
    world.set("acme/flip", metaOf("3001", "acme/flip", "public"));
    remotes.set("acme/flip", fixture.url);
    const restored = await runPreflight(deps(), inputFor(ORG_A, repoId));

    expect(restored).toEqual({ kind: "cache_hit", revisionId: publicJob.revisionId });
    expect((await repoRow(repoId))?.visibility).toBe("public");
    const statuses = await revisionsOf(ORG_A, repoId);
    expect(statuses.find((r) => r.id === publicJob.revisionId)?.status).toBe("published");
  });

  it("treats a revoked grant as a flip: entry broken, public wiki quarantined, checkouts purged", async () => {
    const fixture = publishOnGithub("3002", "acme/revoked");
    const repoId = await addToWorkspace(ORG_A, {
      githubId: "3002",
      fullName: "acme/revoked",
      visibility: "public",
    });
    const publicJob = jobOf(await runPreflight(deps(), inputFor(ORG_A, repoId)));
    await publish(publicJob);
    const checkout = await repoCache.ensureCheckout({
      repoId,
      commitSha: publicJob.commitSha,
      cloneUrl: publicJob.cloneUrl,
      getToken: () => Promise.resolve(null),
    });
    // Private, and no installation of the org was granted it.
    makePrivate("3002", "acme/revoked", fixture.dir);

    const failure = await failureOf(runPreflight(deps(), inputFor(ORG_A, repoId)));

    expectUserFixable(failure, "source_unavailable");
    expect(failure.cause?.message).toContain("acme/revoked");
    expect(await workspaceStatus(ORG_A, repoId)).toBe("broken");
    expect((await repoRow(repoId))?.visibility).toBe("private");
    expect((await revisionsOf(ORG_A, repoId)).map((r) => r.status)).toEqual(["quarantined"]);
    expect(existsSync(checkout)).toBe(false);
    expect(await runsOf(ORG_A, repoId)).toHaveLength(1);

    // The owner grants the installation access: the entry works again.
    grants.get("inst-a")!.add("acme/revoked");
    const job = jobOf(await runPreflight(deps(), inputFor(ORG_A, repoId)));
    expect(job).toMatchObject({ revisionOrgId: ORG_A, installationId: "inst-a" });
    expect(await workspaceStatus(ORG_A, repoId)).toBe("active");
  });

  it("never purges the checkouts of a repository that was already private", async () => {
    const fixture = privateOnGithub("3003", "acme/kept");
    grants.get("inst-a")!.add("acme/kept");
    const repoId = await addToWorkspace(ORG_A, {
      githubId: "3003",
      fullName: "acme/kept",
      visibility: "private",
    });
    // A checkout another run is reading, or is about to reuse.
    const checkout = await repoCache.ensureCheckout({
      repoId,
      commitSha: fixture.shas[0]!,
      cloneUrl: gitUrlFor("acme/kept"),
      getToken: () => Promise.resolve(tokenOf("inst-a")),
    });

    const job = jobOf(await runPreflight(deps(), inputFor(ORG_A, repoId)));

    expect(job).toMatchObject({ revisionOrgId: ORG_A, installationId: "inst-a" });
    expect((await repoRow(repoId))?.visibility).toBe("private");
    expect(existsSync(checkout)).toBe(true);
  });
});

describe("runPreflight — a run the execution timeout ended", () => {
  const HOUR = 60 * 60 * 1000;

  /** A run recorded 13 hours ago and never finished, as a workflow the execution timeout ended leaves it. */
  async function staleRun(orgId: string, repoId: string): Promise<string> {
    const [row] = await withOrgContext(db, orgId, (tx) =>
      tx
        .insert(generationRuns)
        .values({
          orgId,
          repoId,
          trigger: "refresh",
          triggeredBy: USER,
          workflowId: `generate-wiki:${orgId}:${repoId}/${randomUUID()}`,
          status: "running",
          createdAt: new Date(Date.now() - 13 * HOUR),
        })
        .returning({ id: generationRuns.id }),
    );
    return row!.id;
  }

  /** A run as its own Organization reads it. */
  async function runRow(orgId: string, runId: string) {
    const [row] = await withOrgContext(db, orgId, (tx) =>
      tx
        .select({
          status: generationRuns.status,
          failure: generationRuns.failure,
          createdAt: generationRuns.createdAt,
          finishedAt: generationRuns.finishedAt,
        })
        .from(generationRuns)
        .where(eq(generationRuns.id, runId)),
    );
    return row;
  }

  /** Failed as timed out, finished at the latest moment the timeout can have ended it. */
  async function expectClosed(orgId: string, runId: string): Promise<void> {
    const row = await runRow(orgId, runId);
    expect(row).toMatchObject({ status: "failed", failure: TIMED_OUT_FAILURE });
    expect(row?.finishedAt?.getTime()).toBe(row!.createdAt.getTime() + 12 * HOUR);
  }

  it("closes the Organization's stale run before refusing at the quota, which still counts it", async () => {
    publishOnGithub("1090", "stale/quota");
    const repoId = await addToWorkspace(ORG_STALE_QUOTA, {
      githubId: "1090",
      fullName: "stale/quota",
      visibility: "public",
    });
    const stale = await staleRun(ORG_STALE_QUOTA, repoId);
    const elsewhere = await staleRun(ORG_STALE_OTHER, repoId);

    const refused = await failureOf(
      runPreflight(deps({ maxGenerationsPerOrgPerDay: 1 }), inputFor(ORG_STALE_QUOTA, repoId)),
    );

    // Closed, the run still counts: the refusal is the one it met while running.
    expectUserFixable(refused, "quota_exceeded");
    expect(refused.cause?.message).toBe("1 of 1 generations used in the last 24 hours");
    await expectClosed(ORG_STALE_QUOTA, stale);
    // Another Organization's stale run waits for that Organization's next preflight.
    expect(await runRow(ORG_STALE_OTHER, elsewhere)).toMatchObject({
      status: "running",
      failure: null,
      finishedAt: null,
    });
  });

  it("closes the Organization's stale run before refusing a repository it cannot read", async () => {
    // Private on GitHub, and the Organization has no installation that can read it.
    privateOnGithub("2010", "stale/internal");
    const repoId = await addToWorkspace(ORG_STALE, {
      githubId: "2010",
      fullName: "stale/internal",
      visibility: "private",
    });
    const stale = await staleRun(ORG_STALE, repoId);
    const elsewhere = await staleRun(ORG_STALE_OTHER, repoId);

    const failure = await failureOf(runPreflight(deps(), inputFor(ORG_STALE, repoId)));

    expectUserFixable(failure, "source_unavailable");
    await expectClosed(ORG_STALE, stale);
    expect((await runRow(ORG_STALE_OTHER, elsewhere))?.status).toBe("running");
  });

  it("closes the Organization's stale run even for a repository outside its Workspace", async () => {
    const [repo] = await db
      .insert(repos)
      .values({
        githubId: "1091",
        fullName: "stale/elsewhere",
        visibility: "public",
        defaultBranch: "main",
      })
      .returning({ id: repos.id });
    const stale = await staleRun(ORG_STALE, repo!.id);

    const failure = await failureOf(runPreflight(deps(), inputFor(ORG_STALE, repo!.id)));

    expect(failure.type).toBe(FAILURE_TYPE.notInWorkspace);
    await expectClosed(ORG_STALE, stale);
  });
});

describe("runPreflight — the daily limits on Clavis's key", () => {
  /** What Clavis's key costs here, so each test can set a limit from what it spent. */
  const price = () => config.llm.platformSpend.price;

  /**
   * A finished revision of `orgId` (null: a public one) on a repository of its own, whose
   * Generation spent `inputTokens` on Clavis's key: what an earlier Generation left.
   */
  async function earlierRevision(
    orgId: string | null,
    inputTokens = 0,
    options: { scheduleBudget?: boolean } = {},
  ): Promise<{ repoId: string; revisionId: string }> {
    const [repo] = await db
      .insert(repos)
      .values({
        githubId: `earlier-${randomUUID()}`,
        fullName: `earlier/${randomUUID()}`,
        visibility: orgId === null ? "public" : "private",
        defaultBranch: "main",
      })
      .returning({ id: repos.id });
    const [revision] = await withOrgContext(db, orgId, (tx) =>
      tx
        .insert(wikiRevisions)
        .values({
          repoId: repo!.id,
          orgId,
          commitSha: randomUUID().replaceAll("-", "").padEnd(40, "0"),
          generatorVersion: "earlier",
          status: "failed",
          keySource: "platform",
          tokenUsage: { inputTokens, outputTokens: 0 },
          scheduleBudget: options.scheduleBudget ?? false,
        })
        .returning({ id: wikiRevisions.id }),
    );
    return { repoId: repo!.id, revisionId: revision!.id };
  }

  /** `count` runs of `orgId` on the revision, ended as `status`, as earlier Generations left them. */
  async function earlierRuns(
    orgId: string,
    revision: { repoId: string; revisionId: string },
    count: number,
    status: "failed" | "cache_hit",
  ): Promise<void> {
    for (let i = 0; i < count; i += 1) {
      const run = {
        orgId,
        repoId: revision.repoId,
        trigger: "refresh" as const,
        triggeredBy: USER,
        workflowId: `earlier/${randomUUID()}`,
        revisionId: revision.revisionId,
      };
      if (status === "cache_hit") {
        await startRun(db, { ...run, status: "cache_hit" });
      } else {
        const runId = await startRun(db, { ...run, status: "running" });
        await finishRun(db, { orgId, runId, status: "failed", revisionId: null });
      }
    }
  }

  it("refuses a public wiki once public wikis spent the cap, before claiming anything; a published one is still served", async () => {
    publishOnGithub("4001", "limits/capped");
    const repoId = await addToWorkspace(ORG_LIMITS_CAP, {
      githubId: "4001",
      fullName: "limits/capped",
      visibility: "public",
    });
    // Another Organization's public wiki spent a million tokens today: the cap is shared.
    await earlierRevision(null, 1_000_000);
    const spentToday = await publicWikiSpentMicros(db, price(), "members");
    expect(spentToday).toBeGreaterThanOrEqual(220_000);
    // The scheduler's spend has a cap of its own and never counts here.
    await earlierRevision(null, 50_000_000, { scheduleBudget: true });
    expect(await publicWikiSpentMicros(db, price(), "members")).toBe(spentToday);

    const refused = await failureOf(
      runPreflight(
        deps({}, { publicWikisDailyCapMicros: spentToday }),
        inputFor(ORG_LIMITS_CAP, repoId),
      ),
    );

    expectUserFixable(refused, "public_wikis_cap_reached");
    expect(await revisionsOf(ORG_LIMITS_CAP, repoId)).toEqual([]);
    expect(await runsOf(ORG_LIMITS_CAP, repoId)).toEqual([]);

    // Just below the cap, it generates; once published, a Refresh at the cap is a free cache hit.
    const job = jobOf(
      await runPreflight(
        deps({}, { publicWikisDailyCapMicros: spentToday + 1 }),
        inputFor(ORG_LIMITS_CAP, repoId),
      ),
    );
    await publish(job);
    expect(
      await runPreflight(
        deps({}, { publicWikisDailyCapMicros: 0 }),
        inputFor(ORG_LIMITS_CAP, repoId),
      ),
    ).toEqual({ kind: "cache_hit", revisionId: job.revisionId });
  });

  it("refuses an Organization's fourth public wiki of the day as quota_exceeded, naming public wikis", async () => {
    publishOnGithub("4002", "limits/fourth");
    const repoId = await addToWorkspace(ORG_LIMITS_PUBLIC, {
      githubId: "4002",
      fullName: "limits/fourth",
      visibility: "public",
    });
    const threePerDay = deps({ maxPublicWikisPerOrgPerDay: 3 });
    // Three cache hits of a public wiki and three runs of a private one: none is a public wiki
    // generated today.
    await earlierRuns(ORG_LIMITS_PUBLIC, await earlierRevision(null), 3, "cache_hit");
    await earlierRuns(ORG_LIMITS_PUBLIC, await earlierRevision(ORG_LIMITS_PUBLIC), 3, "failed");
    expect(await countRecentPublicRuns(db, ORG_LIMITS_PUBLIC)).toBe(0);

    const first = jobOf(await runPreflight(threePerDay, inputFor(ORG_LIMITS_PUBLIC, repoId)));
    expect(first.revisionOrgId).toBeNull();
    // Two more public wikis generated today make three, with this run's.
    await earlierRuns(ORG_LIMITS_PUBLIC, await earlierRevision(null), 2, "failed");

    const refused = await failureOf(runPreflight(threePerDay, inputFor(ORG_LIMITS_PUBLIC, repoId)));

    expect(refused.type).toBe(FAILURE_TYPE.userFixable);
    expect(refused.details).toEqual([{ reason: "quota_exceeded" }]);
    expect(refused.message).toMatch(/as many public wikis as it can in the last 24 hours/);
    expect(refused.cause?.message).toBe("3 of 3 public wikis generated in the last 24 hours");
    expect(await runsOf(ORG_LIMITS_PUBLIC, repoId)).toHaveLength(1);
    // The overall count had room: 6 runs, the cache hits left out.
    expect(await countRecentRuns(db, ORG_LIMITS_PUBLIC)).toBe(6);
  });

  it("refuses a public wiki on the cap first when the Organization has also had its public wikis", async () => {
    publishOnGithub("4007", "limits/both");
    const repoId = await addToWorkspace(ORG_LIMITS_BOTH, {
      githubId: "4007",
      fullName: "limits/both",
      visibility: "public",
    });
    const threePerDay = { maxPublicWikisPerOrgPerDay: 3 };
    // Its three public wikis of the day, one of which spent a million tokens.
    await earlierRuns(ORG_LIMITS_BOTH, await earlierRevision(null, 1_000_000), 3, "failed");
    expect(await countRecentPublicRuns(db, ORG_LIMITS_BOTH)).toBe(3);
    const spentToday = await publicWikiSpentMicros(db, price(), "members");

    const refused = await failureOf(
      runPreflight(
        deps(threePerDay, { publicWikisDailyCapMicros: spentToday }),
        inputFor(ORG_LIMITS_BOTH, repoId),
      ),
    );

    expectUserFixable(refused, "public_wikis_cap_reached");
    expect(await revisionsOf(ORG_LIMITS_BOTH, repoId)).toEqual([]);
    expect(await runsOf(ORG_LIMITS_BOTH, repoId)).toEqual([]);

    // Below the cap, the Organization's own limit refuses it.
    const quota = await failureOf(
      runPreflight(
        deps(threePerDay, { publicWikisDailyCapMicros: spentToday + 1 }),
        inputFor(ORG_LIMITS_BOTH, repoId),
      ),
    );
    expect(quota.details).toEqual([{ reason: "quota_exceeded" }]);
    expect(quota.message).toBe(PUBLIC_WIKIS_QUOTA_MESSAGE);
  });

  it("refuses a private wiki on Clavis's key once the Organization spent its budget, and only that", async () => {
    privateOnGithub("4003", "budget/notes");
    grants.get("inst-budget")!.add("budget/notes");
    const repoId = await addToWorkspace(ORG_LIMITS_BUDGET, {
      githubId: "4003",
      fullName: "budget/notes",
      visibility: "private",
    });
    // A million tokens of its own private wikis on Clavis's key today; ten million of another
    // Organization's, which are not its spend.
    await earlierRevision(ORG_LIMITS_BUDGET, 1_000_000);
    await earlierRevision(ORG_LIMITS_OTHER, 10_000_000);
    const spentToday = await orgPrivateWikiSpentMicros(db, ORG_LIMITS_BUDGET, price());
    expect(spentToday).toBe(220_000);

    const refused = await failureOf(
      runPreflight(
        deps({}, { orgPrivateWikisDailyBudgetMicros: spentToday }),
        inputFor(ORG_LIMITS_BUDGET, repoId),
      ),
    );

    expectUserFixable(refused, "private_wikis_budget_spent");
    expect(await revisionsOf(ORG_LIMITS_BUDGET, repoId)).toEqual([]);
    expect(await runsOf(ORG_LIMITS_BUDGET, repoId)).toEqual([]);

    // Just below its budget it generates, whatever the public cap and the public wikis say.
    await earlierRuns(ORG_LIMITS_BUDGET, await earlierRevision(null), 1, "failed");
    const job = jobOf(
      await runPreflight(
        deps(
          { maxPublicWikisPerOrgPerDay: 1 },
          { orgPrivateWikisDailyBudgetMicros: spentToday + 1, publicWikisDailyCapMicros: 0 },
        ),
        inputFor(ORG_LIMITS_BUDGET, repoId),
      ),
    );
    expect(job.model.keySource).toBe("platform");
  });

  it("checks none of them on the Organization's own key, where the overall count still applies", async () => {
    privateOnGithub("4004", "acme/own-key");
    grants.get("inst-a")!.add("acme/own-key");
    const repoId = await addToWorkspace(ORG_A, {
      githubId: "4004",
      fullName: "acme/own-key",
      visibility: "private",
    });
    const nothingLeft = { publicWikisDailyCapMicros: 0, orgPrivateWikisDailyBudgetMicros: 0 };

    const job = jobOf(
      await runPreflight(
        deps({ maxPublicWikisPerOrgPerDay: 1 }, nothingLeft),
        inputFor(ORG_A, repoId),
      ),
    );
    expect(job.model).toMatchObject({ keySource: "org", orgId: ORG_A });

    const recent = await countRecentRuns(db, ORG_A);
    const refused = await failureOf(
      runPreflight(
        deps({ maxGenerationsPerOrgPerDay: recent }, nothingLeft),
        inputFor(ORG_A, repoId),
      ),
    );
    expectUserFixable(refused, "quota_exceeded");
    expect(refused.cause?.message).toBe(
      `${recent} of ${recent} generations used in the last 24 hours`,
    );
  });

  it("lets a retried preflight keep its run past every limit, public or private", async () => {
    publishOnGithub("4005", "limits/retried");
    const publicRepo = await addToWorkspace(ORG_LIMITS_RETRY, {
      githubId: "4005",
      fullName: "limits/retried",
      visibility: "public",
    });
    privateOnGithub("4006", "budget/retried");
    grants.get("inst-budget")!.add("budget/retried");
    const privateRepo = await addToWorkspace(ORG_LIMITS_BUDGET, {
      githubId: "4006",
      fullName: "budget/retried",
      visibility: "private",
    });
    // Every limit on Clavis's key is spent once each run has started.
    const spentOut = deps(
      { maxPublicWikisPerOrgPerDay: 1 },
      { publicWikisDailyCapMicros: 0, orgPrivateWikisDailyBudgetMicros: 0 },
    );

    for (const [orgId, repoId] of [
      [ORG_LIMITS_RETRY, publicRepo],
      [ORG_LIMITS_BUDGET, privateRepo],
    ] as const) {
      const input = inputFor(orgId, repoId);
      const first = jobOf(await runPreflight(deps(), input));
      // Temporal retries the activity after the run was recorded.
      const retried = jobOf(await runPreflight(spentOut, input));

      expect(retried.revisionId).toBe(first.revisionId);
      expect(retried.runId).toBe(first.runId);
      expect(first.model.keySource).toBe("platform");
    }
  });
});

describe("runPreflight — a member's run counts as the public wiki's scheduled check", () => {
  const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
  const SIX_HOURS_MS = 6 * 60 * 60 * 1000;

  async function scheduleOf(repoId: string) {
    const [row] = await db
      .select({
        lastCheckedHead: repos.lastCheckedHead,
        lastCheckedAt: repos.lastCheckedAt,
        refreshDueAt: repos.refreshDueAt,
      })
      .from(repos)
      .where(eq(repos.id, repoId));
    return row!;
  }

  /** Due one public interval after a time in [before, after], plus at most 6 hours of jitter. */
  function expectDueAWeekFrom(due: Date | null, before: number, after: number): void {
    expect(config.scheduledRefresh.publicIntervalMs).toBe(WEEK_MS);
    expect(due!.getTime()).toBeGreaterThanOrEqual(before + WEEK_MS);
    expect(due!.getTime()).toBeLessThanOrEqual(after + WEEK_MS + SIX_HOURS_MS);
  }

  it("records the head and the next due time when a member's run claims the public wiki", async () => {
    const fixture = publishOnGithub("5001", "check/claimed");
    const repoId = await addToWorkspace(ORG_A, {
      githubId: "5001",
      fullName: "check/claimed",
      visibility: "public",
    });
    const before = Date.now();

    jobOf(await runPreflight(deps(), inputFor(ORG_A, repoId)));

    const schedule = await scheduleOf(repoId);
    expect(schedule.lastCheckedHead).toBe(fixture.shas[1]);
    expect(schedule.lastCheckedAt).toBeInstanceOf(Date);
    expectDueAWeekFrom(schedule.refreshDueAt, before, Date.now());
  });

  it("records a cache hit as a check too", async () => {
    const fixture = publishOnGithub("5002", "check/cached");
    const repoId = await addToWorkspace(ORG_A, {
      githubId: "5002",
      fullName: "check/cached",
      visibility: "public",
    });
    await publish(jobOf(await runPreflight(deps(), inputFor(ORG_A, repoId))));
    await db
      .update(repos)
      .set({ refreshDueAt: new Date(0), lastCheckedHead: null })
      .where(eq(repos.id, repoId));
    const before = Date.now();

    expect((await runPreflight(deps(), inputFor(ORG_A, repoId))).kind).toBe("cache_hit");

    const schedule = await scheduleOf(repoId);
    expect(schedule.lastCheckedHead).toBe(fixture.shas[1]);
    expectDueAWeekFrom(schedule.refreshDueAt, before, Date.now());
  });

  it("records nothing for a run refused before its claim", async () => {
    publishOnGithub("5003", "check/refused");
    const repoId = await addToWorkspace(ORG_QUOTA, {
      githubId: "5003",
      fullName: "check/refused",
      visibility: "public",
    });

    await failureOf(
      runPreflight(deps({ maxGenerationsPerOrgPerDay: 0 }), inputFor(ORG_QUOTA, repoId)),
    );

    expect(await scheduleOf(repoId)).toEqual({
      lastCheckedHead: null,
      lastCheckedAt: null,
      refreshDueAt: null,
    });
  });

  it("leaves a private repository's global columns alone", async () => {
    privateOnGithub("5004", "check/private");
    grants.get("inst-a")!.add("check/private");
    const repoId = await addToWorkspace(ORG_A, {
      githubId: "5004",
      fullName: "check/private",
      visibility: "private",
    });

    jobOf(await runPreflight(deps(), inputFor(ORG_A, repoId)));

    expect(await scheduleOf(repoId)).toEqual({
      lastCheckedHead: null,
      lastCheckedAt: null,
      refreshDueAt: null,
    });
  });
});

describe("runPreflight — the Platform's scheduled refresh of a public wiki", () => {
  /** The Platform's input for the repository, under its own workflow id. */
  function platformInput(repoId: string, runId: string = randomUUID()) {
    return {
      platform: true as const,
      repoId,
      workflowId: `generate-wiki:platform:${repoId}`,
      runId,
    };
  }

  /**
   * Preflight's dependencies with the scheduler's daily cap set to `capMicros`; by default one
   * that other tests' scheduled spend cannot reach.
   */
  function platformDeps(capMicros = Number.MAX_SAFE_INTEGER): PreflightDeps {
    const base = deps();
    return {
      ...base,
      config: {
        ...base.config,
        scheduledRefresh: { ...base.config.scheduledRefresh, dailyCapMicros: capMicros },
      },
    };
  }

  function platformRunsOf(repoId: string) {
    return db
      .select({
        id: platformRefreshRuns.id,
        status: platformRefreshRuns.status,
        revisionId: platformRefreshRuns.revisionId,
        workflowId: platformRefreshRuns.workflowId,
      })
      .from(platformRefreshRuns)
      .where(eq(platformRefreshRuns.repoId, repoId))
      .orderBy(asc(platformRefreshRuns.createdAt));
  }

  async function scheduleBudgetOf(revisionId: string): Promise<boolean | undefined> {
    const [row] = await withOrgContext(db, null, (tx) =>
      tx
        .select({ scheduleBudget: wikiRevisions.scheduleBudget })
        .from(wikiRevisions)
        .where(eq(wikiRevisions.id, revisionId)),
    );
    return row?.scheduleBudget;
  }

  it("claims the public revision on the scheduler's budget, as a run of no Organization", async () => {
    const fixture = publishOnGithub("6001", "platform/claimed");
    const repoId = await addToWorkspace(ORG_A, {
      githubId: "6001",
      fullName: "platform/claimed",
      visibility: "public",
    });
    const input = platformInput(repoId);

    const job = jobOf(await runPreflight(platformDeps(), input));

    const claimant = `${input.workflowId}/${input.runId}`;
    expect(job).toEqual({
      orgId: null,
      repoId,
      repoFullName: "platform/claimed",
      userId: null,
      trigger: "scheduled",
      revisionId: expect.any(String) as unknown,
      revisionOrgId: null,
      claimant,
      runId: expect.any(String) as unknown,
      commitSha: fixture.shas[1],
      cloneUrl: fixture.url,
      installationId: null,
      model: { provider: "openrouter", modelId: config.llm.platform.model, keySource: "platform" },
      generatorVersion: generatorVersionFor("openrouter", config.llm.platform.model),
      pageConcurrency: config.generation.pageConcurrency,
    });
    expect(await scheduleBudgetOf(job.revisionId)).toBe(true);
    expect(await platformRunsOf(repoId)).toEqual([
      { id: job.runId, status: "running", revisionId: job.revisionId, workflowId: claimant },
    ]);
    expect(await runsOf(ORG_A, repoId)).toEqual([]);
    expect(await notificationsOf(ORG_A, repoId)).toEqual([]);

    // A retried preflight keeps its claim and its run.
    const again = jobOf(await runPreflight(platformDeps(0), input));
    expect(again).toMatchObject({ revisionId: job.revisionId, runId: job.runId });
    expect(await platformRunsOf(repoId)).toHaveLength(1);
  });

  it("serves a head already published as a free cache hit that moves the public pointer", async () => {
    publishOnGithub("6002", "platform/cached");
    const repoId = await addToWorkspace(ORG_A, {
      githubId: "6002",
      fullName: "platform/cached",
      visibility: "public",
    });
    const job = jobOf(await runPreflight(deps(), inputFor(ORG_A, repoId)));
    await publish(job);
    await db.update(repos).set({ publishedRevisionId: null }).where(eq(repos.id, repoId));
    const memberRuns = await runsOf(ORG_A, repoId);

    const result = await runPreflight(platformDeps(0), platformInput(repoId));

    expect(result).toEqual({ kind: "cache_hit", revisionId: job.revisionId });
    expect((await repoRow(repoId))?.publishedRevisionId).toBe(job.revisionId);
    expect(await platformRunsOf(repoId)).toEqual([
      expect.objectContaining({ status: "cache_hit", revisionId: job.revisionId }),
    ]);
    expect(await runsOf(ORG_A, repoId)).toEqual(memberRuns);
    expect(await notificationsOf(ORG_A, repoId)).toHaveLength(0);
  });

  it("refuses once scheduled refreshes spent the scheduler's cap, whatever members spent", async () => {
    publishOnGithub("6003", "platform/capped");
    const repoId = await addToWorkspace(ORG_A, {
      githubId: "6003",
      fullName: "platform/capped",
      visibility: "public",
    });
    const scheduled = await publicWikiSpentMicros(db, config.llm.platformSpend.price, "schedule");

    const refused = await failureOf(runPreflight(platformDeps(scheduled), platformInput(repoId)));

    expectUserFixable(refused, "public_wikis_cap_reached");
    expect(await revisionsOf(ORG_A, repoId)).toEqual([]);
    expect(await platformRunsOf(repoId)).toEqual([]);

    // The members' spend has no say: their cap at 0 still lets the scheduler generate.
    const onMembersCapZero = platformDeps(scheduled + 1);
    onMembersCapZero.config.llm = {
      ...onMembersCapZero.config.llm,
      platformSpend: { ...onMembersCapZero.config.llm.platformSpend, publicWikisDailyCapMicros: 0 },
    };
    expect((await runPreflight(onMembersCapZero, platformInput(repoId))).kind).toBe("generate");
  });

  it("answers busy while a member's run holds the revision", async () => {
    publishOnGithub("6004", "platform/busy");
    const repoId = await addToWorkspace(ORG_A, {
      githubId: "6004",
      fullName: "platform/busy",
      visibility: "public",
    });
    jobOf(await runPreflight(deps(), inputFor(ORG_A, repoId)));

    expect(await runPreflight(platformDeps(), platformInput(repoId))).toEqual({ kind: "busy" });
    expect(await platformRunsOf(repoId)).toEqual([]);
  });

  it("ends its own run when, retried after the head moved, it finds the new revision busy", async () => {
    publishOnGithub("6006", "platform/moved");
    const repoId = await addToWorkspace(ORG_A, {
      githubId: "6006",
      fullName: "platform/moved",
      visibility: "public",
    });
    const input = platformInput(repoId);
    const first = jobOf(await runPreflight(platformDeps(), input));
    // A push moves the head, and a member's run claims the new revision first.
    remotes.set("platform/moved", repoWithHistory([{ "README.md": "# three\n" }]).url);
    jobOf(await runPreflight(deps(), inputFor(ORG_A, repoId)));

    expect(await runPreflight(platformDeps(), input)).toEqual({ kind: "busy" });
    expect(await platformRunsOf(repoId)).toEqual([
      expect.objectContaining({ id: first.runId, status: "failed" }),
    ]);
  });

  it("quarantines a public wiki it can no longer read anonymously, and records no run", async () => {
    const fixture = publishOnGithub("6005", "platform/gone");
    const repoId = await addToWorkspace(ORG_A, {
      githubId: "6005",
      fullName: "platform/gone",
      visibility: "public",
    });
    const job = jobOf(await runPreflight(deps(), inputFor(ORG_A, repoId)));
    await publish(job);
    makePrivate("6005", "platform/gone", fixture.dir);

    const refused = await failureOf(runPreflight(platformDeps(), platformInput(repoId)));

    expectUserFixable(refused, "source_unavailable");
    expect(await repoRow(repoId)).toMatchObject({ visibility: "private" });
    expect((await revisionsOf(ORG_A, repoId)).map((revision) => revision.status)).toEqual([
      "quarantined",
    ]);
    expect(await platformRunsOf(repoId)).toEqual([]);
    // The Workspace entry is the Organization's to update, on its own next run.
    expect(await workspaceStatus(ORG_A, repoId)).toBe("active");
  });
});

describe("runPreflight — a run of a private schedule", () => {
  function scheduledInput(orgId: string, repoId: string, runId: string = randomUUID()) {
    return {
      orgId,
      repoId,
      trigger: "scheduled" as const,
      workflowId: `generate-wiki:${orgId}:${repoId}`,
      runId,
    };
  }

  function recipientsOf(orgId: string, repoId: string) {
    return withOrgContext(db, orgId, (tx) =>
      tx
        .select({ userId: notifications.userId, payload: notifications.payload })
        .from(notifications)
        .where(sql`${notifications.payload} ->> 'repoId' = ${repoId}`)
        .orderBy(asc(notifications.userId)),
    );
  }

  it("records a run with no member that counts toward the Organization's quota", async () => {
    privateOnGithub("7001", "scheduled/run");
    grants.get("inst-a")!.add("scheduled/run");
    const repoId = await addToWorkspace(ORG_A, {
      githubId: "7001",
      fullName: "scheduled/run",
      visibility: "private",
    });
    const before = await countRecentRuns(db, ORG_A);

    const job = jobOf(await runPreflight(deps(), scheduledInput(ORG_A, repoId)));

    expect(job).toMatchObject({ orgId: ORG_A, userId: null, trigger: "scheduled" });
    expect(job).not.toHaveProperty("requestedBy");
    const [run] = await withOrgContext(db, ORG_A, (tx) =>
      tx
        .select({ trigger: generationRuns.trigger, triggeredBy: generationRuns.triggeredBy })
        .from(generationRuns)
        .where(eq(generationRuns.id, job.runId)),
    );
    expect(run).toEqual({ trigger: "scheduled", triggeredBy: null });
    expect(await countRecentRuns(db, ORG_A)).toBe(before + 1);
    expect(await recipientsOf(ORG_A, repoId)).toEqual([]);
  });

  it("tells every member of the Organization about a cache hit, naming the schedule", async () => {
    privateOnGithub("7002", "scheduled/cached");
    grants.get("inst-a")!.add("scheduled/cached");
    const repoId = await addToWorkspace(ORG_A, {
      githubId: "7002",
      fullName: "scheduled/cached",
      visibility: "private",
    });
    const job = jobOf(await runPreflight(deps(), inputFor(ORG_A, repoId)));
    await publish(job);
    await finishRun(db, { orgId: ORG_A, runId: job.runId, status: "succeeded", revisionId: null });

    const result = await runPreflight(deps(), scheduledInput(ORG_A, repoId));

    expect(result).toEqual({ kind: "cache_hit", revisionId: job.revisionId });
    const told = await recipientsOf(ORG_A, repoId);
    expect(told.map((row) => row.userId)).toEqual([COLLEAGUE, USER].sort());
    for (const row of told) {
      expect(row.payload).toMatchObject({ outcome: "cache_hit", trigger: "scheduled" });
    }
  });
});
