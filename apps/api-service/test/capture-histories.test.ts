import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { historyToJSON } from "@temporalio/common/lib/proto-utils.js";
import { TestWorkflowEnvironment } from "@temporalio/testing";
import { bundleWorkflowCode, Worker, type WorkflowBundleWithSourceMap } from "@temporalio/worker";
import { APICallError } from "ai";
import { createRepoCache, type RepoCache } from "../src/clone/repo-cache.js";
import { parseWorkerConfig, type WorkerConfig } from "../src/config.js";
import { withOrgContext, type Db } from "../src/db/client.js";
import { repos, workspaceRepos } from "../src/db/schema.js";
import type {
  GenerateWikiResult,
  MemberGenerationInput,
  PreflightResult,
} from "../src/generation/job.js";
import {
  createMermaidValidator,
  type MermaidValidator,
} from "../src/generation/mermaid/validator.js";
import { generatorVersionFor } from "../src/generation/version.js";
import type { GithubClient } from "../src/github/client.js";
import { createActivities, type Activities } from "../src/temporal/activities.js";
import { createGenerationStarter } from "../src/temporal/client.js";
import { TASK_QUEUE } from "../src/temporal/ids.js";
import type { generateWiki } from "../src/temporal/workflows/index.js";
import { claimRevision, failRevision } from "../src/wiki/store.js";
import { createRepoWithHistory } from "./helpers/git-fixture.js";
import { startGitHttpServer, type GitHttpServer } from "./helpers/git-http-server.js";
import {
  historyText,
  HISTORIES_DIR,
  machineTraces,
  scrubHistory,
  secretsIn,
} from "./helpers/histories.js";
import { routedModel, type MockCall, type MockStep } from "./helpers/mock-model.js";
import { openRouterErrorBody } from "./helpers/openrouter-fetch.js";
import { resetTestDb, seedOrganizations, seedUser, setupTestDb } from "./helpers/test-db.js";

/**
 * Records generateWiki histories for the replay guard (workflow-replay.test.ts).
 * Skipped unless CLAVIS_CAPTURE_HISTORIES names a label, which prefixes every
 * file it writes: `CLAVIS_CAPTURE_HISTORIES=plan5` writes `plan5-published.json`
 * and the others. It never overwrites a file: a history recorded by older
 * workflow code stays, because runs it describes may still be in flight.
 *
 * Every run is real except the model and GitHub's API: the API's own starter
 * starts it, and the worker runs createActivities against Postgres, the repo
 * cache, the Mermaid validator and git over smart HTTP (a local stand-in, so
 * no history names a local path).
 */
const LABEL = process.env.CLAVIS_CAPTURE_HISTORIES ?? "";

/** The workflows directory, exactly as the worker loads it (src/temporal/worker.ts). */
const WORKFLOWS_PATH = fileURLToPath(new URL("../src/temporal/workflows", import.meta.url));

const SCENARIOS = [
  "published",
  "dropped-topic",
  "failed-platform-key",
  "cache-hit",
  "busy-then-published",
] as const;
type Scenario = (typeof SCENARIOS)[number];

function historyPath(scenario: Scenario): string {
  return join(HISTORIES_DIR, `${LABEL}-${scenario}.json`);
}

describe.skipIf(LABEL === "")("capture generateWiki histories", () => {
  const ORG = "org_capture";
  const USER = "user_capture";
  const FILES = {
    "README.md": "# acme lib\n\nA tiny fixture library.\n",
    "src/index.ts":
      'import { store } from "./store.js";\n\nexport const answer = store.get("answer");\n',
    "src/store.ts": 'export const store = new Map<string, number>([["answer", 42]]);\n',
  };
  // Three topic pages on two lanes, so one lane takes a second page.
  const OUTLINE = {
    pages: [
      {
        slug: "overview",
        title: "Overview",
        summary: "What the library is for.",
        kind: "overview",
        candidateFiles: ["README.md"],
      },
      {
        slug: "architecture",
        title: "Architecture",
        summary: "How the modules fit together.",
        kind: "architecture",
        candidateFiles: ["src/index.ts", "src/store.ts"],
      },
      {
        slug: "core",
        title: "Core",
        summary: "The exported answer.",
        kind: "topic",
        candidateFiles: ["src/index.ts"],
      },
      {
        slug: "storage",
        title: "Storage",
        summary: "Where values live.",
        kind: "topic",
        candidateFiles: ["src/store.ts"],
      },
      {
        slug: "usage",
        title: "Usage",
        summary: "How to use the library.",
        kind: "topic",
        candidateFiles: ["README.md"],
      },
    ],
  };
  const READ = { path: "src/index.ts", startLine: 1, endLine: 2 };

  /** The outline as JSON; for a page, a read_file call first, then the page. */
  function route(call: MockCall): MockStep {
    if (call.system.startsWith("TASK: outline")) return { text: JSON.stringify(OUTLINE) };
    const slug = /PAGE_SLUG: (\S+)/.exec(call.system)?.[1];
    if (!call.system.startsWith("TASK: page") || slug === undefined) {
      throw new Error(`unrouted model call: ${call.system.slice(0, 80)}`);
    }
    if (call.toolResults === 0) return { toolCalls: [{ toolName: "read_file", input: READ }] };
    const title = OUTLINE.pages.find((page) => page.slug === slug)?.title ?? slug;
    return {
      text: `# ${title}\n\nEverything starts in \`src/index.ts\`; see [Architecture](./architecture).\n`,
    };
  }

  /** What the real OpenRouter adapter throws for these statuses (src/llm/errors.ts classifies them). */
  function providerError(statusCode: 402 | 503, message: string): APICallError {
    return new APICallError({
      message,
      url: "https://openrouter.ai/api/v1/chat/completions",
      requestBodyValues: {},
      statusCode,
      responseBody: JSON.stringify(openRouterErrorBody(statusCode, message)),
    });
  }

  /** A model that answers like `route`, except that the storage page's calls throw `error`. */
  function failingStorage(error: () => Error, attempts: { count: number }) {
    return routedModel((call) => {
      if (call.system.includes("PAGE_SLUG: storage")) {
        attempts.count += 1;
        throw error();
      }
      return route(call);
    });
  }

  let env: TestWorkflowEnvironment;
  let workflowBundle: WorkflowBundleWithSourceMap;
  let db: Db;
  let closeDb: () => Promise<void>;
  let mermaid: MermaidValidator;
  let repoCache: RepoCache;
  let gitServer: GitHttpServer;
  let config: WorkerConfig;
  let scratch: string;
  let lastGithubId = 800_000;
  const remotes = new Map<string, string>();
  const fixtureDirs: string[] = [];

  /** Public repositories only: the Organization has no installation, so this is never asked. */
  const github: GithubClient = {
    getRepo: () => Promise.resolve(null),
    getRepoAsInstallation: () => Promise.resolve(null),
    getUserByLogin: () => Promise.resolve(null),
    getInstallationAccount: () => Promise.resolve(null),
    mintInstallationToken: () =>
      Promise.reject(Object.assign(new Error("HttpError: Not Found"), { status: 404 })),
  };

  function gitUrlFor(fullName: string): string {
    const url = remotes.get(fullName);
    if (url === undefined) throw new Error(`no remote for ${fullName}`);
    return url;
  }

  beforeAll(async () => {
    expect(LABEL).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
    // Refuse before spending a minute on runs whose histories could not be written.
    expect(SCENARIOS.filter((scenario) => existsSync(historyPath(scenario)))).toEqual([]);
    // The stand-in git server listens on 127.0.0.1; no machine proxy may take git away from it.
    vi.stubEnv("no_proxy", "127.0.0.1");
    env = await TestWorkflowEnvironment.createTimeSkipping();
    workflowBundle = await bundleWorkflowCode({ workflowsPath: WORKFLOWS_PATH });
    ({ db, close: closeDb } = setupTestDb());
    await resetTestDb();
    await seedOrganizations([ORG]);
    await seedUser(USER, [ORG]);
    mermaid = await createMermaidValidator();
    // Every repository is public: anonymous reads succeed, as on github.com.
    gitServer = await startGitHttpServer(() => true);
    scratch = mkdtempSync(join(tmpdir(), "clavis-capture-"));
    const defaults = parseWorkerConfig(process.env);
    config = {
      ...defaults,
      repoCache: { ...defaults.repoCache, rootDir: join(scratch, "cache") },
      generation: { ...defaults.generation, pageConcurrency: 2 },
      // This file's one Organization generates many public wikis; the limit has tests of its own.
      guardrails: { ...defaults.guardrails, maxPublicWikisPerOrgPerDay: 1_000 },
    };
    repoCache = createRepoCache({ rootDir: config.repoCache.rootDir });
    mkdirSync(HISTORIES_DIR, { recursive: true });
  }, 180_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    await gitServer?.close();
    await mermaid?.close();
    await closeDb?.();
    await env?.teardown();
    for (const dir of [scratch, ...fixtureDirs]) {
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  /** A public repository in ORG's Workspace, served by the stand-in git server. */
  async function addRepo(name: string): Promise<{ repoId: string; sha: string }> {
    const fullName = `acme/${name}`;
    const fixture = createRepoWithHistory([FILES]);
    fixtureDirs.push(fixture.dir);
    remotes.set(fullName, gitServer.serve(fullName, fixture.dir));
    lastGithubId += 1;
    const [row] = await db
      .insert(repos)
      .values({
        githubId: String(lastGithubId),
        fullName,
        visibility: "public",
        defaultBranch: "main",
      })
      .returning({ id: repos.id });
    const repoId = row!.id;
    await withOrgContext(db, ORG, (tx) =>
      tx.insert(workspaceRepos).values({ orgId: ORG, repoId, addedBy: USER }),
    );
    return { repoId, sha: fixture.shas[0]! };
  }

  function activitiesWith(model: ReturnType<typeof routedModel>): Activities {
    return createActivities({
      db,
      config,
      github,
      repoCache,
      modelFactory: () => model,
      mermaid,
      gitUrlFor,
    });
  }

  /**
   * Starts one generateWiki as the API does (createGenerationStarter: the
   * production task queue, workflow id and execution timeout) and runs it to
   * completion. `whileRunning` may act on the run before its result is
   * awaited; the time-skipping server skips no time until then.
   */
  async function run(
    repoId: string,
    activities: Activities,
    options: {
      trigger?: MemberGenerationInput["trigger"];
      whileRunning?: () => Promise<void>;
    } = {},
  ): Promise<{ workflowId: string; result: GenerateWikiResult }> {
    const worker = await Worker.create({
      connection: env.nativeConnection,
      taskQueue: TASK_QUEUE,
      workflowBundle,
      activities,
    });
    return worker.runUntil(async () => {
      const { workflowId, started } = await createGenerationStarter(env.client).start({
        orgId: ORG,
        repoId,
        trigger: options.trigger ?? "add",
        userId: USER,
      });
      expect(started).toBe(true);
      await options.whileRunning?.();
      const handle = env.client.workflow.getHandle<typeof generateWiki>(workflowId);
      return { workflowId, result: await handle.result() };
    });
  }

  /** Writes the latest run of `workflowId` as the scenario's history, never over an existing file. */
  async function save(scenario: Scenario, workflowId: string): Promise<void> {
    const history = await env.client.workflow.getHandle(workflowId).fetchHistory();
    const json = JSON.parse(historyToJSON(history)) as unknown;
    scrubHistory(json);
    const text = historyText(json);
    expect({ secrets: secretsIn(text), traces: machineTraces(text) }).toEqual({
      secrets: [],
      traces: [],
    });
    writeFileSync(historyPath(scenario), `${JSON.stringify(json, null, 2)}\n`, { flag: "wx" });
  }

  it("records a public repository published with every page", async () => {
    const { repoId } = await addRepo("published");

    const { workflowId, result } = await run(repoId, activitiesWith(routedModel(route)));

    expect(result).toMatchObject({ outcome: "published", failure: null });
    await save("published", workflowId);
  }, 120_000);

  it("records a topic page dropped after its retries, the rest published", async () => {
    const { repoId } = await addRepo("dropped-topic");
    const attempts = { count: 0 };
    const model = failingStorage(
      () => providerError(503, "No available model provider that meets your routing requirements"),
      attempts,
    );

    const { workflowId, result } = await run(repoId, activitiesWith(model));

    expect(result).toMatchObject({ outcome: "published", failure: null });
    expect(attempts.count).toBe(3); // generatePage's RetryPolicy
    await save("dropped-topic", workflowId);
  }, 120_000);

  it("records a generation failed by the Platform Key running out of credit mid-run", async () => {
    const { repoId } = await addRepo("failed-platform-key");
    const attempts = { count: 0 };
    const model = failingStorage(() => providerError(402, "Insufficient credits"), attempts);

    const { workflowId, result } = await run(repoId, activitiesWith(model));

    // A non-retryable LlmPlatform failure: one attempt, then finalizeFailure records it.
    expect(result).toMatchObject({
      outcome: "failed",
      failure: { kind: "system", reason: "llm_platform" },
    });
    expect(attempts.count).toBe(1);
    await save("failed-platform-key", workflowId);
  }, 120_000);

  it("records a Refresh that is a cache hit", async () => {
    const { repoId } = await addRepo("cache-hit");
    const activities = activitiesWith(routedModel(route));
    // Adding the repository publishes the commit; that run's history is not kept.
    await run(repoId, activities);

    const { workflowId, result } = await run(repoId, activities, { trigger: "refresh" });

    expect(result).toMatchObject({ outcome: "cache_hit", failure: null });
    // The same workflow id again (one per Organization and repository): its latest run is saved.
    await save("cache-hit", workflowId);
  }, 120_000);

  it("records a run that waits out another run's claim, then publishes", async () => {
    const { repoId, sha } = await addRepo("busy");
    // Another Organization's run holds a live claim on the same public revision.
    const other = "generate-wiki:org_other:busy/other-run";
    const claim = await claimRevision(
      db,
      {
        repoId,
        orgId: null,
        commitSha: sha,
        generatorVersion: generatorVersionFor("openrouter", config.llm.platform.model),
      },
      other,
      "platform",
    );
    expect(claim.kind).toBe("claimed");
    const real = activitiesWith(routedModel(route));
    const preflights: Array<PreflightResult["kind"]> = [];
    // The real preflight, observed: the test waits for its first answer.
    const activities: Activities = {
      ...real,
      preflight: async (input) => {
        const result = await real.preflight(input);
        preflights.push(result.kind);
        return result;
      },
    };

    const { workflowId, result } = await run(repoId, activities, {
      whileRunning: async () => {
        await vi.waitFor(() => expect(preflights).toEqual(["busy"]), { timeout: 30_000 });
        // The other run fails; after its two-minute sleep this run takes the revision over.
        await failRevision(
          db,
          { revisionId: claim.revisionId, orgId: null, claimant: other },
          { step: "pages", message: "Generation failed during the pages step.", detail: null },
        );
      },
    });

    expect(result).toMatchObject({ outcome: "published", failure: null });
    expect(preflights).toEqual(["busy", "generate"]);
    await save("busy-then-published", workflowId);
  }, 120_000);
});
