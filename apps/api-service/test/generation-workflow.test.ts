import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApplicationFailure, Context } from "@temporalio/activity";
import { CancelledFailure, WorkflowFailedError } from "@temporalio/client";
import { MockActivityEnvironment, TestWorkflowEnvironment } from "@temporalio/testing";
import { bundleWorkflowCode, Worker, type WorkflowBundleWithSourceMap } from "@temporalio/worker";
import { APICallError, NoObjectGeneratedError } from "ai";
import { sql, type SQL } from "drizzle-orm";
import type { GenerationNotificationPayload, RunFailure } from "@clavis/shared";
import { createRepoCache, type RepoCache } from "../src/clone/repo-cache.js";
import { parseWorkerConfig, type WorkerConfig } from "../src/config.js";
import { withOrgContext, type Db } from "../src/db/client.js";
import { repos, workspaceRepos } from "../src/db/schema.js";
import { FAILURE_TYPE, USER_FIXABLE_MESSAGES, userFixable } from "../src/generation/failures.js";
import type {
  FailureInfo,
  GenerateWikiInput,
  MemberGenerationInput,
  GenerateWikiResult,
  GenerationJob,
  OutlineSummary,
  PreflightResult,
} from "../src/generation/job.js";
import {
  createMermaidValidator,
  type MermaidValidator,
} from "../src/generation/mermaid/validator.js";
import { generatorVersionFor } from "../src/generation/version.js";
import type { GithubClient, GithubRepoMetadata } from "../src/github/client.js";
import { recordInstallation } from "../src/github/installations.js";
import { createOpenRouterModelFactory, type ModelFactory } from "../src/llm/models.js";
import { saveOrgLlmConfig } from "../src/llm/org-config.js";
import { SourceUnavailableError } from "../src/source/resolve.js";
import { createActivities, type Activities } from "../src/temporal/activities.js";
import { generationWorkflowId, platformGenerationWorkflowId } from "../src/temporal/ids.js";
import type { generateWiki } from "../src/temporal/workflows/index.js";
import { getArtifact, listPages } from "../src/wiki/store.js";
import { createRepoWithHistory } from "./helpers/git-fixture.js";
import { startGitHttpServer, type GitHttpServer } from "./helpers/git-http-server.js";
import { failingModel, routedModel, type MockCall, type MockStep } from "./helpers/mock-model.js";
import { openRouterErrorBody, openRouterFetch } from "./helpers/openrouter-fetch.js";
import { resetTestDb, seedOrganizations, seedUser, setupTestDb } from "./helpers/test-db.js";

let env: TestWorkflowEnvironment;
let workflowBundle: WorkflowBundleWithSourceMap;
let runs = 0;

beforeAll(async () => {
  env = await TestWorkflowEnvironment.createTimeSkipping();
  // Bundled once; every test's Worker reuses it instead of re-running webpack.
  workflowBundle = await bundleWorkflowCode({
    workflowsPath: fileURLToPath(new URL("../src/temporal/workflows/index.ts", import.meta.url)),
  });
}, 120_000);

afterAll(async () => {
  await env?.teardown();
}, 120_000);

function nextTaskQueue(): string {
  runs += 1;
  return `generation-test-${runs}`;
}

/** Runs one generateWiki to completion on a task queue of its own. */
async function runWorkflow(
  activities: Activities,
  input: GenerateWikiInput,
  workflowId?: string,
): Promise<GenerateWikiResult> {
  const taskQueue = nextTaskQueue();
  const worker = await Worker.create({
    connection: env.nativeConnection,
    taskQueue,
    workflowBundle,
    activities,
  });
  return worker.runUntil(
    env.client.workflow.execute<typeof generateWiki>("generateWiki", {
      taskQueue,
      workflowId:
        workflowId ??
        `${"platform" in input ? platformGenerationWorkflowId(input.repoId) : generationWorkflowId(input.orgId, input.repoId)}:${taskQueue}`,
      args: [input],
    }),
  );
}

describe("generateWiki orchestration", () => {
  // Stand-in activities: these tests pin what the workflow decides from what
  // its activities report, so nothing here touches a database or a model.
  const INPUT: MemberGenerationInput = {
    orgId: "org_fake",
    repoId: "repo_fake",
    trigger: "refresh",
    userId: "user_fake",
  };
  const JOB: GenerationJob = {
    orgId: "org_fake",
    repoId: "repo_fake",
    repoFullName: "acme/fake",
    userId: "user_fake",
    trigger: "refresh",
    revisionId: "revision_fake",
    revisionOrgId: null,
    claimant: "generate-wiki:org_fake:repo_fake/run_fake",
    runId: "run_fake",
    commitSha: "a".repeat(40),
    cloneUrl: "https://github.com/acme/fake.git",
    installationId: null,
    model: { provider: "openrouter", modelId: "z-ai/glm-5.3-flash", keySource: "platform" },
    generatorVersion: generatorVersionFor("openrouter", "z-ai/glm-5.3-flash"),
    pageConcurrency: 2,
  };
  const OUTLINE: OutlineSummary = {
    pages: [
      { slug: "overview", kind: "overview" },
      { slug: "architecture", kind: "architecture" },
      { slug: "t1", kind: "topic" },
      { slug: "t2", kind: "topic" },
      { slug: "t3", kind: "topic" },
      { slug: "t4", kind: "topic" },
    ],
  };
  const BUSY: PreflightResult = { kind: "busy" };
  const GENERATE: PreflightResult = { kind: "generate", job: JOB };
  type FailureRecord = Parameters<Activities["finalizeFailure"]>[0];

  function fakeActivities(overrides: Partial<Activities> = {}): Activities {
    return {
      preflight: () => Promise.resolve(GENERATE),
      acquireSource: () => Promise.resolve(),
      planOutline: () => Promise.resolve(OUTLINE),
      generatePage: () => Promise.resolve(),
      assembleArtifacts: () => Promise.resolve(),
      publish: () => Promise.resolve(),
      finalizeSuccess: () => Promise.resolve(),
      finalizeFailure: () => Promise.resolve(),
      ...overrides,
    };
  }

  /** What userFixable() in src/generation/failures.ts throws. */
  function userFixableFailure(reason: string, message: string, cause?: Error): ApplicationFailure {
    return ApplicationFailure.create({
      type: "UserFixable",
      nonRetryable: true,
      message,
      details: [{ reason }],
      cause,
    });
  }

  /** Runs a generation whose topic page t1 fails with `failure` while t2 is being written. */
  async function failFirstPage(failure: ApplicationFailure) {
    const started: string[] = [];
    const recorded: FailureRecord[] = [];
    const result = await runWorkflow(
      fakeActivities({
        generatePage: async (_job, slug) => {
          started.push(slug);
          if (slug === "t1") throw failure;
          // t2 is still in flight when t1 fails: it finishes, and nothing new starts.
          await delay(300);
        },
        finalizeFailure: (record) => {
          recorded.push(record);
          return Promise.resolve();
        },
      }),
      INPUT,
    );
    return { result, started: started.sort(), recorded };
  }

  it("writes topics through a bounded pool, then overview and architecture, keeping what succeeded", async () => {
    const calls: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    let t3Attempts = 0;
    let assembled: string[] = [];
    let published: string[] = [];
    const result = await runWorkflow(
      fakeActivities({
        generatePage: async (_job, slug) => {
          calls.push(slug);
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          try {
            // Long enough that both lanes' pages are in flight together even
            // when a loaded runner hands the second task over late.
            await delay(250);
            if (slug === "t3") {
              t3Attempts += 1;
              throw new Error("the model kept timing out");
            }
          } finally {
            inFlight -= 1;
          }
        },
        assembleArtifacts: (_job, keepSlugs) => {
          assembled = keepSlugs;
          return Promise.resolve();
        },
        publish: (_job, keepSlugs) => {
          published = keepSlugs;
          return Promise.resolve();
        },
      }),
      INPUT,
    );

    expect(result).toEqual({ outcome: "published", revisionId: "revision_fake", failure: null });
    expect(maxInFlight).toBe(2);
    expect(t3Attempts).toBe(3);
    // Overview and architecture start only after every topic page settled.
    expect(calls.slice(-2)).toEqual(["overview", "architecture"]);
    expect(assembled).toEqual(["overview", "architecture", "t1", "t2", "t4"]);
    expect(published).toEqual(assembled);
  });

  it("polls a busy revision every two minutes until preflight reports it published", async () => {
    const scheduledAt: number[] = [];
    const result = await runWorkflow(
      fakeActivities({
        preflight: () => {
          scheduledAt.push(Context.current().info.scheduledTimestampMs);
          return Promise.resolve<PreflightResult>(
            scheduledAt.length < 3 ? BUSY : { kind: "cache_hit", revisionId: "revision_other" },
          );
        },
      }),
      INPUT,
    );

    expect(result).toEqual({ outcome: "cache_hit", revisionId: "revision_other", failure: null });
    expect(scheduledAt).toHaveLength(3);
    // Server time, which the test environment skips forward: two minutes really passed.
    expect(scheduledAt[1]! - scheduledAt[0]!).toBeGreaterThanOrEqual(120_000);
  });

  it("ends a Platform run at once, recording nothing, when another run holds the revision", async () => {
    let preflights = 0;
    const recorded: FailureRecord[] = [];
    const result = await runWorkflow(
      fakeActivities({
        preflight: () => {
          preflights += 1;
          return Promise.resolve(BUSY);
        },
        finalizeFailure: (record) => {
          recorded.push(record);
          return Promise.resolve();
        },
      }),
      { platform: true, repoId: "repo_fake" },
    );

    expect(result).toEqual({ outcome: "busy", revisionId: null, failure: null });
    expect(preflights).toBe(1);
    expect(recorded).toEqual([]);
  });

  it("gives up on a revision that stays busy and records a system failure", async () => {
    let polls = 0;
    const recorded: FailureRecord[] = [];
    const result = await runWorkflow(
      fakeActivities({
        preflight: () => {
          polls += 1;
          return Promise.resolve(BUSY);
        },
        finalizeFailure: (record) => {
          recorded.push(record);
          return Promise.resolve();
        },
      }),
      INPUT,
    );

    const failure: FailureInfo = {
      kind: "system",
      reason: "busy_timeout",
      message: "Timed out waiting for another generation of this revision to finish.",
      detail: null,
    };
    expect(result).toEqual({ outcome: "failed", revisionId: null, failure });
    expect(polls).toBe(90);
    expect(recorded).toEqual([{ generate: INPUT, job: null, step: "preflight", failure }]);
  }, 60_000);

  it("stops starting pages after a user-fixable failure and records it", async () => {
    const run = await failFirstPage(
      userFixableFailure(
        "llm_invalid_key",
        "The key was rejected.",
        new Error("No auth credentials found"),
      ),
    );

    // The message is the member's instruction; the provider's words are the detail.
    const failure: FailureInfo = {
      kind: "user_fixable",
      reason: "llm_invalid_key",
      message: "The key was rejected.",
      detail: "No auth credentials found",
    };
    expect(run.result).toEqual({ outcome: "failed", revisionId: "revision_fake", failure });
    expect(run.started).toEqual(["t1", "t2"]);
    expect(run.recorded).toEqual([{ generate: INPUT, job: JOB, step: "pages", failure }]);
  });

  it("stops starting pages when the platform's own key is rejected", async () => {
    const run = await failFirstPage(
      ApplicationFailure.create({
        type: "LlmPlatform",
        nonRetryable: true,
        message: "The platform's model provider rejected the request (llm_no_credits).",
        cause: new Error("Insufficient credits"),
      }),
    );

    const failure: FailureInfo = {
      kind: "system",
      reason: "llm_platform",
      message: "Generation failed during the pages step.",
      detail:
        "The platform's model provider rejected the request (llm_no_credits). <- Insufficient credits",
    };
    expect(run.result).toEqual({ outcome: "failed", revisionId: "revision_fake", failure });
    expect(run.started).toEqual(["t1", "t2"]);
    expect(run.recorded).toEqual([{ generate: INPUT, job: JOB, step: "pages", failure }]);
  });

  it("fails the generation when the overview page fails, before architecture is written", async () => {
    const calls: string[] = [];
    const recorded: FailureRecord[] = [];
    let assembled = false;
    const result = await runWorkflow(
      fakeActivities({
        generatePage: (_job, slug) => {
          calls.push(slug);
          if (slug !== "overview") return Promise.resolve();
          return Promise.reject(
            ApplicationFailure.create({
              type: "LlmFatal",
              nonRetryable: true,
              message: "The provider refused the request (HTTP 400).",
            }),
          );
        },
        assembleArtifacts: () => {
          assembled = true;
          return Promise.resolve();
        },
        finalizeFailure: (record) => {
          recorded.push(record);
          return Promise.resolve();
        },
      }),
      INPUT,
    );

    const failure: FailureInfo = {
      kind: "system",
      reason: "llm_fatal",
      message: "Generation failed during the overview step.",
      detail: "The provider refused the request (HTTP 400).",
    };
    expect(result).toEqual({ outcome: "failed", revisionId: "revision_fake", failure });
    expect(calls.at(-1)).toBe("overview");
    expect(calls).not.toContain("architecture");
    expect(assembled).toBe(false);
    expect(recorded).toEqual([{ generate: INPUT, job: JOB, step: "overview", failure }]);
  });

  it("names the step and the type of a system failure", async () => {
    const recorded: FailureRecord[] = [];
    const result = await runWorkflow(
      fakeActivities({
        publish: () =>
          Promise.reject(
            ApplicationFailure.create({
              type: "ValidationFailed",
              nonRetryable: true,
              message: 'page "t1" is empty',
            }),
          ),
        finalizeFailure: (record) => {
          recorded.push(record);
          return Promise.resolve();
        },
      }),
      INPUT,
    );

    const failure: FailureInfo = {
      kind: "system",
      reason: "validation_failed",
      message: "Generation failed during the publish step.",
      detail: 'page "t1" is empty',
    };
    expect(result).toEqual({ outcome: "failed", revisionId: "revision_fake", failure });
    expect(recorded).toEqual([{ generate: INPUT, job: JOB, step: "publish", failure }]);
  });

  it("never retries any of the failure types, even one not marked non-retryable", async () => {
    for (const type of Object.values(FAILURE_TYPE)) {
      let attempts = 0;
      const result = await runWorkflow(
        fakeActivities({
          planOutline: () => {
            attempts += 1;
            // No nonRetryable flag: only the RetryPolicy's list can stop the retries.
            return Promise.reject(
              ApplicationFailure.create({ type, message: `a ${type} failure` }),
            );
          },
        }),
        INPUT,
      );
      expect({ type, outcome: result.outcome, attempts }).toEqual({
        type,
        outcome: "failed",
        attempts: 1,
      });
    }
  });

  it("completes with the failure even when the failure cannot be recorded", async () => {
    let attempts = 0;
    const result = await runWorkflow(
      fakeActivities({
        preflight: () =>
          Promise.reject(userFixableFailure("quota_exceeded", "The daily quota is used up.")),
        finalizeFailure: () => {
          attempts += 1;
          return Promise.reject(new Error("the database is down"));
        },
      }),
      INPUT,
    );

    expect(result).toEqual({
      outcome: "failed",
      revisionId: null,
      failure: {
        kind: "user_fixable",
        reason: "quota_exceeded",
        message: "The daily quota is used up.",
        detail: null,
      },
    });
    expect(attempts).toBe(10);
  });

  it("records a cancelled generation, then ends cancelled", async () => {
    let polls = 0;
    const recorded: FailureRecord[] = [];
    const taskQueue = nextTaskQueue();
    const worker = await Worker.create({
      connection: env.nativeConnection,
      taskQueue,
      workflowBundle,
      activities: fakeActivities({
        preflight: () => {
          polls += 1;
          return Promise.resolve(BUSY);
        },
        finalizeFailure: (record) => {
          recorded.push(record);
          return Promise.resolve();
        },
      }),
    });
    const outcome = await worker.runUntil(async () => {
      const handle = await env.client.workflow.start<typeof generateWiki>("generateWiki", {
        taskQueue,
        workflowId: `cancelled:${taskQueue}`,
        args: [INPUT],
      });
      // Time only skips while a result is awaited, so the workflow now sits
      // in its two-minute sleep between busy polls.
      await vi.waitFor(() => expect(polls).toBe(1), { timeout: 10_000 });
      await handle.cancel();
      return handle.result().then(
        () => null,
        (error: unknown) => error,
      );
    });

    expect(outcome).toBeInstanceOf(WorkflowFailedError);
    expect((outcome as WorkflowFailedError).cause).toBeInstanceOf(CancelledFailure);
    const failure: FailureInfo = {
      kind: "system",
      reason: "cancelled",
      message: "Generation was cancelled.",
      detail: null,
    };
    expect(recorded).toEqual([{ generate: INPUT, job: null, step: "preflight", failure }]);
  });
});

describe("generation pipeline", () => {
  // Real Postgres, real git repositories (file:// for public ones, smart HTTP
  // behind GitHub's Basic challenge for private ones), the real repo cache,
  // Mermaid validator and agent tools — only the model is scripted.
  const ORG = "org_generation";
  const USER = "user_generation";
  /** Another member of ORG, who asked for a Generation while one was running. */
  const COLLEAGUE = "user_generation_colleague";
  /** ORG's GitHub App installation, and the LLM Configuration ORG stored. */
  const INSTALLATION = "inst-generation";
  const ORG_MODEL = "anthropic/claude-haiku-5.5";
  const ORG_KEY = "sk-or-v1-org-generation";

  const FILES = {
    "README.md": "# acme lib\n\nA tiny fixture library.\n",
    "src/index.ts":
      'import { store } from "./store.js";\n\nexport const answer = store.get("answer");\n',
    "src/store.ts": 'export const store = new Map<string, number>([["answer", 42]]);\n',
  };
  const SLUGS = ["overview", "architecture", "core", "storage"];
  const TITLES = ["Overview", "Architecture", "Core", "Storage"];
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
    ],
  };
  /** Every page reads these lines, so every page cites exactly them. */
  const READ = { path: "src/index.ts", startLine: 1, endLine: 2 };
  const VALID_DIAGRAM = "flowchart TD\n  A[Caller] --> B[Store]";
  // Unclosed label: a parse error mermaid 12.1.0 reports on line 2.
  const BROKEN_DIAGRAM = "flowchart TD\n  A[Caller --> B[Store]";
  const FIXED_DIAGRAM = "flowchart TD\n  A[Caller] --> B[Fixed store]";

  function titleOf(slug: string): string {
    return OUTLINE.pages.find((page) => page.slug === slug)?.title ?? slug;
  }

  /** The core page plans a broken diagram, so every run exercises the repair loop. */
  function pageMarkdown(slug: string, extra = ""): string {
    const diagram = slug === "core" ? BROKEN_DIAGRAM : VALID_DIAGRAM;
    return [
      `# ${titleOf(slug)}`,
      "",
      "Everything starts in `src/index.ts`; see [Architecture](./architecture).",
      extra,
      "",
      "```mermaid",
      diagram,
      "```",
      "",
    ].join("\n");
  }

  /**
   * Answers each prompt by its marker line: the outline as JSON; for a page,
   * a read_file call first and then the page; for a repair, the fixed diagram.
   */
  function wikiRoute(pageText: (slug: string) => string = pageMarkdown) {
    return (call: MockCall): MockStep => {
      if (call.system.startsWith("TASK: repair-mermaid")) {
        return { text: "```mermaid\n" + FIXED_DIAGRAM + "\n```" };
      }
      if (call.system.startsWith("TASK: outline")) return { text: JSON.stringify(OUTLINE) };
      const slug = /PAGE_SLUG: (\S+)/.exec(call.system)?.[1];
      if (!call.system.startsWith("TASK: page") || slug === undefined) {
        throw new Error(`unrouted model call: ${call.system.slice(0, 80)}`);
      }
      if (call.toolResults === 0) return { toolCalls: [{ toolName: "read_file", input: READ }] };
      return { text: pageText(slug) };
    };
  }

  /** What the real OpenRouter adapter throws when an upstream is unavailable. */
  function unavailable(): APICallError {
    return new APICallError({
      message: "No available model provider that meets your routing requirements",
      url: "https://openrouter.ai/api/v1/chat/completions",
      requestBodyValues: {},
      statusCode: 503,
      responseBody: JSON.stringify({
        error: {
          code: 503,
          message: "No available model provider that meets your routing requirements",
        },
      }),
    });
  }

  let db: Db;
  let closeDb: () => Promise<void>;
  let mermaid: MermaidValidator;
  let repoCache: RepoCache;
  let scratch: string;
  let config: WorkerConfig;
  let gitServer: GitHttpServer;
  let lastGithubId = 700_000;
  /** Every repository on this fake GitHub, by full name. */
  const world = new Map<string, GithubRepoMetadata>();
  /** The private repositories INSTALLATION was granted. */
  const granted = new Set<string>();
  /** fullName -> the git URL standing in for https://github.com/<fullName>.git. */
  const remotes = new Map<string, string>();
  /** Installation ids a token was minted for, in order. */
  const minted: string[] = [];
  /** Fixture repositories this suite created, removed after the last test. */
  const fixtureDirs: string[] = [];
  const tokenOf = (installationId: string): string => `ghs_${installationId}`;

  /**
   * Behaves like GitHub, as the real client in src/github/app.ts reports it. A
   * login token sees public repositories only; an installation sees every
   * public repository and the private ones it was granted; anything else —
   * an installation GitHub does not know included — is null. Minting a token
   * for an unknown installation is GitHub's 404, which the real client throws.
   */
  const github: GithubClient = {
    getRepo: (_reader, owner, repo) => {
      const meta = world.get(`${owner}/${repo}`);
      return Promise.resolve(meta?.visibility === "public" ? meta : null);
    },
    getRepoAsInstallation: (installationId, owner, repo) => {
      const fullName = `${owner}/${repo}`;
      const meta = world.get(fullName);
      if (meta === undefined || installationId !== INSTALLATION) return Promise.resolve(null);
      return Promise.resolve(meta.visibility === "public" || granted.has(fullName) ? meta : null);
    },
    getUserByLogin: () => Promise.resolve(null),
    getInstallationAccount: (installationId) =>
      Promise.resolve(installationId === INSTALLATION ? { login: "acme" } : null),
    mintInstallationToken: (installationId) => {
      if (installationId !== INSTALLATION) {
        return Promise.reject(Object.assign(new Error("HttpError: Not Found"), { status: 404 }));
      }
      minted.push(installationId);
      return Promise.resolve(tokenOf(installationId));
    },
  };

  /** A name nothing serves: git cannot read it, anonymously or not. */
  const gitUrlFor = (fullName: string): string =>
    remotes.get(fullName) ?? pathToFileURL(join(scratch, "no-such-remote", fullName)).toString();

  beforeAll(async () => {
    ({ db, close: closeDb } = setupTestDb());
    await resetTestDb();
    await seedOrganizations([ORG]);
    await seedUser(USER, [ORG]);
    await seedUser(COLLEAGUE, [ORG]);
    mermaid = await createMermaidValidator();
    scratch = mkdtempSync(join(tmpdir(), "clavis-generation-"));
    repoCache = createRepoCache({ rootDir: join(scratch, "cache") });
    const defaults = parseWorkerConfig(process.env);
    config = {
      ...defaults,
      repoCache: { ...defaults.repoCache, rootDir: join(scratch, "cache") },
      generation: { ...defaults.generation, pageConcurrency: 2 },
      // This file's one Organization generates many public wikis; the limit has tests of its own.
      guardrails: { ...defaults.guardrails, maxPublicWikisPerOrgPerDay: 1_000 },
    };
    // A private repository answers only a token of the installation that was granted it.
    gitServer = await startGitHttpServer(
      (fullName, password) => password === tokenOf(INSTALLATION) && granted.has(fullName),
    );
    await recordInstallation(db, {
      orgId: ORG,
      installationId: INSTALLATION,
      accountLogin: "acme",
    });
    await saveOrgLlmConfig(db, config.llm.masterKey, {
      orgId: ORG,
      model: ORG_MODEL,
      apiKey: ORG_KEY,
    });
  }, 120_000);

  afterAll(async () => {
    await gitServer?.close();
    await mermaid?.close();
    await closeDb?.();
    for (const dir of [scratch, ...fixtureDirs]) {
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  beforeEach(() => {
    // The private repositories are served on 127.0.0.1. A proxy configured on
    // the machine must not route git away from them (as in git.test.ts).
    // libcurl reads the lowercase name before NO_PROXY; Windows treats the two
    // as one variable, so stubbing both there would leave it set after
    // unstubAllEnvs.
    vi.stubEnv("no_proxy", "127.0.0.1");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  /** A fixture repository, removed after the last test. */
  function repoWithHistory(commits: Array<Record<string, string>>) {
    const fixture = createRepoWithHistory(commits);
    fixtureDirs.push(fixture.dir);
    return fixture;
  }

  /** A repository on the fake GitHub and in ORG's Workspace, served from a fresh fixture. */
  async function addRepo(
    name: string,
    visibility: "public" | "private" = "public",
  ): Promise<{ repoId: string; fullName: string; sha: string }> {
    const fullName = `acme/${name}`;
    const fixture = repoWithHistory([FILES]);
    lastGithubId += 1;
    const githubId = String(lastGithubId);
    world.set(fullName, {
      githubId,
      fullName,
      visibility,
      defaultBranch: "main",
      sizeKb: 1,
      cloneUrl: `https://github.com/${fullName}.git`,
      description: null,
      language: null,
      stars: 0,
    });
    if (visibility === "private") {
      granted.add(fullName);
      remotes.set(fullName, gitServer.serve(fullName, fixture.dir));
    } else {
      remotes.set(fullName, fixture.url);
    }
    const [row] = await db
      .insert(repos)
      .values({ githubId, fullName, visibility, defaultBranch: "main" })
      .returning({ id: repos.id });
    const repoId = row!.id;
    await withOrgContext(db, ORG, (tx) =>
      tx.insert(workspaceRepos).values({ orgId: ORG, repoId, addedBy: USER }),
    );
    return { repoId, fullName, sha: fixture.shas[0]! };
  }

  function activitiesWith(modelFactory: ModelFactory, workerConfig = config): Activities {
    return createActivities({
      db,
      config: workerConfig,
      github,
      repoCache,
      modelFactory,
      mermaid,
      gitUrlFor,
    });
  }

  function generate(
    repoId: string,
    modelFactory: ModelFactory,
    options: { config?: WorkerConfig; workflowId?: string } = {},
  ): Promise<GenerateWikiResult> {
    return runWorkflow(
      activitiesWith(modelFactory, options.config),
      { orgId: ORG, repoId, trigger: "add", userId: USER },
      options.workflowId,
    );
  }

  /** A job as preflight hands it over, for running one activity on its own. */
  function jobFor(
    repo: { repoId: string; fullName: string; sha: string },
    overrides: Partial<GenerationJob> = {},
  ): GenerationJob {
    return {
      orgId: ORG,
      repoId: repo.repoId,
      repoFullName: repo.fullName,
      userId: USER,
      trigger: "add",
      revisionId: "00000000-0000-4000-8000-000000000001",
      revisionOrgId: null,
      claimant: "test/claimant",
      runId: "00000000-0000-4000-8000-000000000002",
      commitSha: repo.sha,
      cloneUrl: gitUrlFor(repo.fullName),
      installationId: null,
      model: { provider: "openrouter", modelId: config.llm.platform.model, keySource: "platform" },
      generatorVersion: generatorVersionFor("openrouter", config.llm.platform.model),
      pageConcurrency: 2,
      ...overrides,
    };
  }

  /** What an activity rejected with, which must be an ApplicationFailure. */
  async function failureOf(attempt: Promise<unknown>): Promise<ApplicationFailure> {
    const error = await attempt.then(
      () => null,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(ApplicationFailure);
    return error as ApplicationFailure;
  }

  /** Reads as ORG: its own rows plus every public one. */
  function query<Row extends Record<string, unknown>>(statement: SQL): Promise<Row[]> {
    return withOrgContext(db, ORG, async (tx) => [...(await tx.execute(statement))] as Row[]);
  }

  /** Checks a run's outcome and returns the revision it names, as the store reads it. */
  function revisionOf(
    result: GenerateWikiResult,
    outcome: GenerateWikiResult["outcome"],
    orgId: string | null = null,
  ): { revisionId: string; orgId: string | null } {
    expect(result.outcome).toBe(outcome);
    if (outcome !== "failed") expect(result.failure).toBeNull();
    expect(result.revisionId).toBeTypeOf("string");
    return { revisionId: result.revisionId ?? "", orgId };
  }

  async function publishedPointer(repoId: string): Promise<string | null> {
    const [row] = await query<{ published_revision_id: string | null }>(
      sql`SELECT published_revision_id FROM repos WHERE id = ${repoId}`,
    );
    return row?.published_revision_id ?? null;
  }

  async function runStatuses(repoId: string): Promise<string[]> {
    const rows = await query<{ status: string }>(
      sql`SELECT status FROM generation_runs WHERE repo_id = ${repoId} ORDER BY created_at, id`,
    );
    return rows.map((row) => row.status);
  }

  /** Why each run of the repository failed, oldest first; null for a run that did not fail. */
  async function runFailures(repoId: string): Promise<Array<RunFailure | null>> {
    const rows = await query<{ failure: RunFailure | null }>(
      sql`SELECT failure FROM generation_runs WHERE repo_id = ${repoId} ORDER BY created_at, id`,
    );
    return rows.map((row) => row.failure);
  }

  async function notificationsFor(repoId: string) {
    const rows = await query<{ type: string; payload: GenerationNotificationPayload }>(
      sql`SELECT type, payload FROM notifications
          WHERE payload->>'repoId' = ${repoId} ORDER BY created_at, id`,
    );
    return rows.map(({ type, payload }) => ({
      type,
      outcome: payload.outcome,
      revisionId: payload.revisionId,
      failure: payload.failure,
    }));
  }

  /** Every string and byte payload of a workflow history, decoded as text. */
  function historyText(history: unknown): string {
    const parts: string[] = [];
    const visit = (node: unknown): void => {
      if (node instanceof Uint8Array) parts.push(Buffer.from(node).toString("utf8"));
      else if (typeof node === "string") parts.push(node);
      else if (Array.isArray(node)) for (const item of node) visit(item);
      else if (typeof node === "object" && node !== null) {
        for (const value of Object.values(node)) visit(value);
      }
    };
    visit(history);
    return parts.join("\n");
  }

  it("publishes a public revision end to end", async () => {
    const repo = await addRepo("lib");
    const model = routedModel(wikiRoute());

    const result = await generate(repo.repoId, () => model);

    const revision = revisionOf(result, "published");
    const rows = await query(
      sql`SELECT org_id, commit_sha, generator_version, status, model_used, claimed_by,
                 (token_usage->>'totalTokens')::int > 0 AS used_tokens
          FROM wiki_revisions WHERE id = ${revision.revisionId}`,
    );
    expect(rows).toEqual([
      {
        org_id: null,
        commit_sha: repo.sha,
        generator_version: generatorVersionFor("openrouter", config.llm.platform.model),
        status: "published",
        model_used: config.llm.platform.model,
        claimed_by: null,
        used_tokens: true,
      },
    ]);

    const pages = await listPages(db, revision);
    expect(pages.map((page) => page.slug)).toEqual(SLUGS);
    for (const page of pages) expect(page.citations).toEqual([READ]);
    const core = pages.find((page) => page.slug === "core")!;
    expect(core.markdown).toContain(FIXED_DIAGRAM);
    expect(core.markdown).not.toContain(BROKEN_DIAGRAM);

    const llmsTxt = await getArtifact(db, revision, "llms_txt");
    for (const slug of SLUGS) expect(llmsTxt).toContain(`(./${slug}.md)`);
    const llmsFullTxt = await getArtifact(db, revision, "llms_full_txt");
    for (const title of TITLES) expect(llmsFullTxt).toContain(`# ${title}`);

    expect(await publishedPointer(repo.repoId)).toBe(revision.revisionId);
    expect(await runStatuses(repo.repoId)).toEqual(["succeeded"]);
    expect(await runFailures(repo.repoId)).toEqual([null]);
    expect(await notificationsFor(repo.repoId)).toEqual([
      {
        type: "generation.succeeded",
        outcome: "published",
        revisionId: revision.revisionId,
        failure: null,
      },
    ]);
  }, 60_000);

  it("publishes a public wiki as a Platform run: its own run, and no Organization told", async () => {
    const repo = await addRepo("platform-lib");

    const result = await runWorkflow(
      activitiesWith(() => routedModel(wikiRoute())),
      {
        platform: true,
        repoId: repo.repoId,
      },
    );

    const revision = revisionOf(result, "published");
    expect(await publishedPointer(repo.repoId)).toBe(revision.revisionId);
    expect(
      await query(sql`SELECT status, revision_id, finished_at IS NOT NULL AS finished
          FROM platform_refresh_runs WHERE repo_id = ${repo.repoId}`),
    ).toEqual([{ status: "succeeded", revision_id: revision.revisionId, finished: true }]);
    expect(
      await query(
        sql`SELECT schedule_budget FROM wiki_revisions WHERE id = ${revision.revisionId}`,
      ),
    ).toEqual([{ schedule_budget: true }]);
    expect(await runStatuses(repo.repoId)).toEqual([]);
    expect(await notificationsFor(repo.repoId)).toEqual([]);
  }, 60_000);

  it("records a failed Platform run on its revision and its own run, telling nobody", async () => {
    const repo = await addRepo("platform-thin");
    const thin = { pages: OUTLINE.pages.filter((page) => page.slug !== "storage") };
    const model = routedModel(() => ({ text: JSON.stringify(thin) }));

    const result = await runWorkflow(
      activitiesWith(() => model),
      {
        platform: true,
        repoId: repo.repoId,
      },
    );

    expect(result.outcome).toBe("failed");
    const [run] = await query<{ status: string; failure: RunFailure | null }>(
      sql`SELECT status, failure FROM platform_refresh_runs WHERE repo_id = ${repo.repoId}`,
    );
    expect(run).toMatchObject({ status: "failed", failure: { step: "outline" } });
    expect(
      await query(sql`SELECT status FROM wiki_revisions WHERE repo_id = ${repo.repoId}`),
    ).toEqual([{ status: "failed" }]);
    expect(await runStatuses(repo.repoId)).toEqual([]);
    expect(await notificationsFor(repo.repoId)).toEqual([]);
  }, 60_000);

  it("short-circuits a second run for the same commit as a cache hit, without the model", async () => {
    const repo = await addRepo("cached");
    const first = await generate(repo.repoId, () => routedModel(wikiRoute()));
    const untouched = routedModel(() => {
      throw new Error("a cache hit must not call the model");
    });

    const second = await generate(repo.repoId, () => untouched);

    expect(second).toEqual({ outcome: "cache_hit", revisionId: first.revisionId, failure: null });
    expect(untouched.doGenerateCalls).toHaveLength(0);
    expect(await runStatuses(repo.repoId)).toEqual(["succeeded", "cache_hit"]);
    const notifications = await notificationsFor(repo.repoId);
    expect(notifications.map((n) => n.outcome)).toEqual(["published", "cache_hit"]);
    expect(await publishedPointer(repo.repoId)).toBe(first.revisionId);
  }, 60_000);

  it("retries a page whose model call failed transiently, then publishes it", async () => {
    const repo = await addRepo("flaky");
    const route = wikiRoute();
    let failures = 0;
    const model = routedModel((call) => {
      if (call.system.includes("PAGE_SLUG: storage") && failures === 0) {
        failures += 1;
        throw unavailable();
      }
      return route(call);
    });

    const result = await generate(repo.repoId, () => model);

    const revision = revisionOf(result, "published");
    expect(failures).toBe(1);
    const pages = await listPages(db, revision);
    expect(pages.map((page) => page.slug)).toEqual(SLUGS);
  }, 60_000);

  it("drops a topic page that fails every attempt and publishes the rest without it", async () => {
    const repo = await addRepo("partial");
    // The overview links to the page that will be dropped.
    const route = wikiRoute((slug) =>
      pageMarkdown(slug, slug === "overview" ? "Values live in [Storage](./storage)." : ""),
    );
    let storageAttempts = 0;
    const model = routedModel((call) => {
      if (call.system.includes("PAGE_SLUG: storage")) {
        storageAttempts += 1;
        throw unavailable();
      }
      return route(call);
    });

    const result = await generate(repo.repoId, () => model);

    const revision = revisionOf(result, "published");
    expect(storageAttempts).toBe(3); // generatePage's RetryPolicy: three attempts
    const pages = await listPages(db, revision);
    expect(pages.map((page) => page.slug)).toEqual(["overview", "architecture", "core"]);
    const overview = pages.find((page) => page.slug === "overview")!;
    expect(overview.markdown).toContain("Values live in Storage.");
    expect(overview.markdown).not.toContain("(./storage)");
    expect(await getArtifact(db, revision, "llms_txt")).not.toContain("./storage.md");
    expect(await getArtifact(db, revision, "llms_full_txt")).not.toContain("# Storage");
  }, 60_000);

  it("drops a topic page whose model never reads a file, and publishes the rest", async () => {
    const repo = await addRepo("unread");
    const route = wikiRoute();
    let storageAttempts = 0;
    const model = routedModel((call) => {
      // Written from memory: the page at once, without a single read_file call.
      if (call.system.includes("PAGE_SLUG: storage")) {
        storageAttempts += 1;
        return { text: pageMarkdown("storage") };
      }
      return route(call);
    });

    const result = await generate(repo.repoId, () => model);

    const revision = revisionOf(result, "published");
    // The refusal is a plain Error: generatePage's RetryPolicy ran all three attempts.
    expect(storageAttempts).toBe(3);
    const pages = await listPages(db, revision);
    expect(pages.map((page) => page.slug)).toEqual(["overview", "architecture", "core"]);
    for (const page of pages) expect(page.citations).toEqual([READ]);
  }, 60_000);

  it("publishes a revision whose Overview reads nothing, synthesised from the cited topic pages", async () => {
    // The Overview and Architecture pages synthesise the finished topic pages, so the read
    // gate applies to topic pages only: an Overview that reads nothing still publishes.
    const repo = await addRepo("synthesised");
    const route = wikiRoute();
    let overviewCalls = 0;
    const model = routedModel((call) => {
      if (call.system.includes("PAGE_SLUG: overview")) {
        overviewCalls += 1;
        return { text: pageMarkdown("overview") };
      }
      return route(call);
    });

    const result = await generate(repo.repoId, () => model);

    const revision = revisionOf(result, "published");
    expect(overviewCalls).toBe(1);
    const pages = await listPages(db, revision);
    expect(pages.map((page) => page.slug)).toEqual(SLUGS);
    expect(pages.map((page) => [page.slug, page.citations])).toEqual([
      ["overview", []],
      ["architecture", [READ]],
      ["core", [READ]],
      ["storage", [READ]],
    ]);
    expect(await getArtifact(db, revision, "llms_txt")).toContain("(./overview.md)");
    expect(await publishedPointer(repo.repoId)).toBe(revision.revisionId);
    expect(await runStatuses(repo.repoId)).toEqual(["succeeded"]);
  }, 60_000);

  it("keeps the last good revision when a later generation fails", async () => {
    const repo = await addRepo("keeper");
    const good = await generate(repo.repoId, () => routedModel(wikiRoute()));
    // A push: the remote's HEAD is now a new commit.
    const pushed = repoWithHistory([
      FILES,
      { "src/store.ts": "export const store = new Map<string, number>();\n" },
    ]);
    remotes.set(repo.fullName, pushed.url);
    // The real OpenRouter adapter, answering as OpenRouter does for a key it rejects.
    const { fetch, requests } = openRouterFetch({
      status: 401,
      body: openRouterErrorBody(401, "No auth credentials found"),
    });

    const failed = await generate(repo.repoId, createOpenRouterModelFactory({ fetch }));

    const revision = revisionOf(failed, "failed");
    expect(revision.revisionId).not.toBe(good.revisionId);
    // A public repository runs on the Platform Key, which the Organization
    // cannot fix: a system failure, with OpenRouter's own words
    // kept as the revision's diagnostics.
    const message = "Generation failed during the outline step.";
    expect(failed.failure).toMatchObject({ kind: "system", reason: "llm_platform", message });
    const detail = failed.failure?.detail ?? "";
    expect(detail).toMatch(
      /^The platform's model provider rejected the request \(llm_invalid_key\)\./,
    );
    expect(detail).toContain("No auth credentials found");
    // Non-retryable: one request, and no retry of it.
    expect(requests.map((request) => request.url)).toEqual([
      "https://openrouter.ai/api/v1/chat/completions",
    ]);
    expect(await publishedPointer(repo.repoId)).toBe(good.revisionId);
    expect(
      await query(
        sql`SELECT commit_sha, status, failed_step, failure_reason
            FROM wiki_revisions WHERE id = ${revision.revisionId}`,
      ),
    ).toEqual([
      {
        commit_sha: pushed.shas[1],
        status: "failed",
        failed_step: "outline",
        failure_reason: `${message} — ${detail}`,
      },
    ]);
    expect(await runStatuses(repo.repoId)).toEqual(["succeeded", "failed"]);
    // The run row says why for the Generation status, with the step and
    // without the diagnostics, which every member of the Organization reads.
    expect(await runFailures(repo.repoId)).toStrictEqual([
      null,
      { kind: "system", reason: "llm_platform", message, step: "outline" },
    ]);
    const notification = (await notificationsFor(repo.repoId)).at(-1);
    expect(notification).toMatchObject({
      type: "generation.failed",
      outcome: "failed",
      revisionId: revision.revisionId,
    });
    // The diagnostics stay on the revision row: the notification has no detail.
    expect(notification?.failure).toStrictEqual({
      kind: "system",
      reason: "llm_platform",
      message,
    });
  }, 60_000);

  it("fails an outline that plans too few topic pages twice, keeping the published wiki and both replies", async () => {
    const repo = await addRepo("thin");
    const good = await generate(repo.repoId, () => routedModel(wikiRoute()));
    const pushed = repoWithHistory([
      FILES,
      { "src/store.ts": "export const store = new Map<string, number>();\n" },
    ]);
    remotes.set(repo.fullName, pushed.url);
    // Two code files ask for two topic pages; this model plans one, whatever it is told.
    const thin = { pages: OUTLINE.pages.filter((page) => page.slug !== "storage") };
    const outlineCalls: MockCall[] = [];
    const model = routedModel((call) => {
      if (!call.system.startsWith("TASK: outline")) {
        throw new Error(`unrouted model call: ${call.system.slice(0, 80)}`);
      }
      outlineCalls.push(call);
      return { text: JSON.stringify(thin) };
    });

    const failed = await generate(repo.repoId, () => model);

    const revision = revisionOf(failed, "failed");
    const message =
      "The wiki's outline planned 1 topic page on its second try, where this repository needs " +
      "at least 2, so no wiki was written. The wiki already published, if any, stays as it " +
      "is. Refresh the repository to try again.";
    expect(failed.failure).toStrictEqual({
      kind: "system",
      reason: "outline_too_few_pages",
      message,
      detail: null,
    });
    // One activity attempt, two outline calls: the second told what was missing.
    expect(outlineCalls).toHaveLength(2);
    expect(outlineCalls[1]?.user).toContain("Your outline plans 1 topic page.");
    expect(await publishedPointer(repo.repoId)).toBe(good.revisionId);
    expect(
      await query(
        sql`SELECT status, failed_step, failure_reason, outline, outline_replies
            FROM wiki_revisions WHERE id = ${revision.revisionId}`,
      ),
    ).toEqual([
      {
        status: "failed",
        failed_step: "outline",
        failure_reason: message,
        outline: null,
        outline_replies: [JSON.stringify(thin), JSON.stringify(thin)],
      },
    ]);
    expect(await runFailures(repo.repoId)).toStrictEqual([
      null,
      { kind: "system", reason: "outline_too_few_pages", message, step: "outline" },
    ]);
    expect((await notificationsFor(repo.repoId)).at(-1)?.failure).toStrictEqual({
      kind: "system",
      reason: "outline_too_few_pages",
      message,
    });
  }, 60_000);

  describe("the outline step when an outline call fails", () => {
    /** One topic page: short of the two that FILES' two code files ask for. */
    const THIN_REPLY = JSON.stringify({
      pages: OUTLINE.pages.filter((page) => page.slug !== "storage"),
    });
    /** The tokens of one scripted model call (stepResult's default). */
    const ONE_CALL = {
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
      cacheReadTokens: 0,
      reasoningTokens: 0,
    };

    /** A job whose revision preflight really claimed, for running the outline step on its own. */
    async function claimedJob(name: string): Promise<GenerationJob> {
      const repo = await addRepo(name);
      const result = await activitiesWith(() => {
        throw new Error("preflight calls no model");
      }).preflight({
        orgId: ORG,
        repoId: repo.repoId,
        trigger: "add",
        userId: USER,
        workflowId: generationWorkflowId(ORG, repo.repoId),
        runId: randomUUID(),
      });
      if (result.kind !== "generate") throw new Error(`expected a job, got ${result.kind}`);
      return result.job;
    }

    /** Runs the outline step with a model whose outline calls answer `calls`, in order. */
    function planOutlineWith(job: GenerationJob, calls: Array<() => MockStep>): Promise<unknown> {
      let next = 0;
      const model = routedModel(() => {
        const call = calls[next];
        next += 1;
        if (call === undefined) throw new Error(`outline call ${next} was not expected`);
        return call();
      });
      return new MockActivityEnvironment().run(activitiesWith(() => model).planOutline, job).then(
        () => null,
        (thrown: unknown) => thrown,
      );
    }

    /** What the outline step left on the revision: its replies and the tokens counted. */
    async function outlineRecord(job: GenerationJob) {
      const [row] = await query<{ outline_replies: string[] | null; token_usage: unknown }>(
        sql`SELECT outline_replies, token_usage FROM wiki_revisions WHERE id = ${job.revisionId}`,
      );
      return row;
    }

    const thin = (): MockStep => ({ text: THIN_REPLY });

    it("keeps the first call's reply and tokens when the second meets a provider error, still retryable", async () => {
      const job = await claimedJob("second-call-unavailable");
      const outage = unavailable();

      const thrown = await planOutlineWith(job, [
        thin,
        () => {
          throw outage;
        },
      ]);

      // The provider's error itself, as Temporal's RetryPolicy has always seen it.
      expect(thrown).toBe(outage);
      expect(await outlineRecord(job)).toEqual({
        outline_replies: [THIN_REPLY],
        token_usage: ONE_CALL,
      });
    }, 60_000);

    it("keeps both replies and both calls' tokens when the second reply is unreadable, still retryable", async () => {
      const job = await claimedJob("second-call-unreadable");

      const thrown = await planOutlineWith(job, [
        thin,
        () => ({ text: "I cannot help with that." }),
      ]);

      expect(thrown).not.toBeInstanceOf(ApplicationFailure);
      expect(NoObjectGeneratedError.isInstance(thrown)).toBe(true);
      expect(await outlineRecord(job)).toEqual({
        outline_replies: [THIN_REPLY, "I cannot help with that."],
        token_usage: { ...ONE_CALL, inputTokens: 20, outputTokens: 10, totalTokens: 30 },
      });
    }, 60_000);

    it("keeps the first call's reply and tokens when the second call's key is refused, still non-retryable", async () => {
      const job = await claimedJob("second-call-refused");
      const refused = new APICallError({
        message: "No auth credentials found",
        url: "https://openrouter.ai/api/v1/chat/completions",
        requestBodyValues: {},
        statusCode: 401,
      });

      const thrown = await planOutlineWith(job, [
        thin,
        () => {
          throw refused;
        },
      ]);

      // Classified as the Platform Key's rejection, as before.
      expect(thrown).toBeInstanceOf(ApplicationFailure);
      const failure = thrown as ApplicationFailure;
      expect(failure.type).toBe(FAILURE_TYPE.llmPlatform);
      expect(failure.nonRetryable).toBe(true);
      expect(failure.cause).toBe(refused);
      expect(await outlineRecord(job)).toEqual({
        outline_replies: [THIN_REPLY],
        token_usage: ONE_CALL,
      });
    }, 60_000);

    it("keeps nothing when the first call fails, for Temporal to retry the step", async () => {
      const job = await claimedJob("first-call-unavailable");
      const outage = unavailable();

      const thrown = await planOutlineWith(job, [
        () => {
          throw outage;
        },
      ]);

      expect(thrown).toBe(outage);
      expect(await outlineRecord(job)).toEqual({ outline_replies: null, token_usage: null });
    }, 60_000);
  });

  it("tells every member who asked how the run ended, published or failed", async () => {
    const repo = await addRepo("asked-twice");
    // The queue's fresh run: the member who asked first, and the other one.
    const asked: MemberGenerationInput = {
      orgId: ORG,
      repoId: repo.repoId,
      trigger: "refresh",
      userId: USER,
      requestedBy: [COLLEAGUE],
    };

    const published = await runWorkflow(
      activitiesWith(() => routedModel(wikiRoute())),
      asked,
    );
    const pushed = repoWithHistory([
      FILES,
      { "src/store.ts": "export const store = new Map<string, number>();\n" },
    ]);
    remotes.set(repo.fullName, pushed.url);
    const thin = { pages: OUTLINE.pages.filter((page) => page.slug !== "storage") };
    const failed = await runWorkflow(
      activitiesWith(() => routedModel(() => ({ text: JSON.stringify(thin) }))),
      asked,
    );

    expect([published.outcome, failed.outcome]).toEqual(["published", "failed"]);
    expect(
      await query(
        sql`SELECT user_id, type FROM notifications
            WHERE payload->>'repoId' = ${repo.repoId} ORDER BY created_at, id`,
      ),
    ).toEqual([
      { user_id: USER, type: "generation.succeeded" },
      { user_id: COLLEAGUE, type: "generation.succeeded" },
      { user_id: USER, type: "generation.failed" },
      { user_id: COLLEAGUE, type: "generation.failed" },
    ]);
  }, 60_000);

  it("tells every member how a scheduled run ended, naming the schedule", async () => {
    const repo = await addRepo("scheduled-twice");
    const scheduled = { orgId: ORG, repoId: repo.repoId, trigger: "scheduled" as const };

    const published = await runWorkflow(
      activitiesWith(() => routedModel(wikiRoute())),
      scheduled,
    );
    const pushed = repoWithHistory([
      FILES,
      { "src/store.ts": "export const store = new Map<string, number>();\n" },
    ]);
    remotes.set(repo.fullName, pushed.url);
    const thin = { pages: OUTLINE.pages.filter((page) => page.slug !== "storage") };
    const failed = await runWorkflow(
      activitiesWith(() => routedModel(() => ({ text: JSON.stringify(thin) }))),
      scheduled,
    );

    expect([published.outcome, failed.outcome]).toEqual(["published", "failed"]);
    expect(
      await query(
        sql`SELECT user_id, type, payload->>'trigger' AS trigger FROM notifications
            WHERE payload->>'repoId' = ${repo.repoId} ORDER BY created_at, user_id`,
      ),
    ).toEqual([
      { user_id: USER, type: "generation.succeeded", trigger: "scheduled" },
      { user_id: COLLEAGUE, type: "generation.succeeded", trigger: "scheduled" },
      { user_id: USER, type: "generation.failed", trigger: "scheduled" },
      { user_id: COLLEAGUE, type: "generation.failed", trigger: "scheduled" },
    ]);
    expect(
      await query(
        sql`SELECT trigger, triggered_by FROM generation_runs
            WHERE repo_id = ${repo.repoId} ORDER BY created_at`,
      ),
    ).toEqual([
      { trigger: "scheduled", triggered_by: null },
      { trigger: "scheduled", triggered_by: null },
    ]);
  }, 60_000);

  it("tells nobody when a scheduled run is refused for a daily limit", async () => {
    const repo = await addRepo("scheduled-quota");
    const noQuota: WorkerConfig = {
      ...config,
      guardrails: { ...config.guardrails, maxGenerationsPerOrgPerDay: 0 },
    };

    const result = await runWorkflow(
      activitiesWith(() => routedModel(wikiRoute()), noQuota),
      {
        orgId: ORG,
        repoId: repo.repoId,
        trigger: "scheduled",
      },
    );

    expect(result.outcome).toBe("failed");
    expect(result.failure?.reason).toBe("quota_exceeded");
    expect(await notificationsFor(repo.repoId)).toEqual([]);
    expect(await runStatuses(repo.repoId)).toEqual([]);
  }, 60_000);

  it("tells nobody when a scheduled run fails before it started anything", async () => {
    const repo = await addRepo("scheduled-unreachable");
    const activities: Activities = {
      ...activitiesWith(() => routedModel(wikiRoute())),
      preflight: () => Promise.reject(new Error("GitHub is out of reach")),
    };

    const result = await runWorkflow(activities, {
      orgId: ORG,
      repoId: repo.repoId,
      trigger: "scheduled",
    });

    expect(result).toMatchObject({ outcome: "failed", revisionId: null });
    expect(result.failure?.kind).toBe("system");
    expect(await notificationsFor(repo.repoId)).toEqual([]);
    expect(await runStatuses(repo.repoId)).toEqual([]);
  }, 120_000);

  it("publishes nothing when the revision fails validation", async () => {
    const repo = await addRepo("empty-page");
    // The model leaves one page with nothing but its heading.
    const model = routedModel(
      wikiRoute((slug) => (slug === "storage" ? "# Storage\n" : pageMarkdown(slug))),
    );

    const result = await generate(repo.repoId, () => model);

    revisionOf(result, "failed");
    const message = "Generation failed during the publish step.";
    expect(result.failure).toMatchObject({ kind: "system", reason: "validation_failed", message });
    const detail = result.failure?.detail ?? "";
    expect(detail).toContain('page "storage"');
    expect(await publishedPointer(repo.repoId)).toBeNull();
    expect(
      await query(
        sql`SELECT status, failed_step, failure_reason
            FROM wiki_revisions WHERE repo_id = ${repo.repoId}`,
      ),
    ).toEqual([
      { status: "failed", failed_step: "publish", failure_reason: `${message} — ${detail}` },
    ]);
    expect(await runStatuses(repo.repoId)).toEqual(["failed"]);
    expect(await runFailures(repo.repoId)).toStrictEqual([
      { kind: "system", reason: "validation_failed", message, step: "publish" },
    ]);
  }, 60_000);

  it("refuses a checkout over the file-count Guardrail, and evicts it", async () => {
    const repo = await addRepo("too-large");
    const untouched = routedModel(() => {
      throw new Error("an oversized repository must not reach the model");
    });
    // The fixture has three files.
    const strict: WorkerConfig = {
      ...config,
      guardrails: { ...config.guardrails, maxRepoFiles: 1 },
    };

    const result = await generate(repo.repoId, () => untouched, { config: strict });

    const revision = revisionOf(result, "failed");
    const failure: FailureInfo = {
      kind: "user_fixable",
      reason: "too_large",
      message: USER_FIXABLE_MESSAGES.too_large,
      detail: null,
    };
    expect(result.failure).toEqual(failure);
    expect(untouched.doGenerateCalls).toHaveLength(0);
    expect(await repoCache.readMeta(repo.repoId, repo.sha)).toBeNull();
    expect(
      await query(
        sql`SELECT status, failed_step, failure_reason
            FROM wiki_revisions WHERE id = ${revision.revisionId}`,
      ),
    ).toEqual([
      { status: "failed", failed_step: "clone", failure_reason: USER_FIXABLE_MESSAGES.too_large },
    ]);
    expect(await runStatuses(repo.repoId)).toEqual(["failed"]);
    expect(await runFailures(repo.repoId)).toStrictEqual([
      {
        kind: "user_fixable",
        reason: "too_large",
        message: USER_FIXABLE_MESSAGES.too_large,
        step: "clone",
      },
    ]);
    expect((await notificationsFor(repo.repoId)).at(-1)?.failure).toStrictEqual({
      kind: "user_fixable",
      reason: "too_large",
      message: USER_FIXABLE_MESSAGES.too_large,
    });
  }, 60_000);

  it("generates a private repository through the org's installation, on the org's own key", async () => {
    const repo = await addRepo("private-lib", "private");
    const model = routedModel(wikiRoute());
    const keys = new Set<string>();
    const workflowId = `private:${repo.repoId}`;
    minted.length = 0;

    const result = await generate(
      repo.repoId,
      (modelId, apiKey) => {
        keys.add(`${modelId} ${apiKey}`);
        return model;
      },
      { workflowId },
    );

    const revision = revisionOf(result, "published", ORG);
    expect(
      await query(
        sql`SELECT org_id, generator_version, status, model_used
            FROM wiki_revisions WHERE id = ${revision.revisionId}`,
      ),
    ).toEqual([
      {
        org_id: ORG,
        generator_version: generatorVersionFor("openrouter", ORG_MODEL),
        status: "published",
        model_used: ORG_MODEL,
      },
    ]);
    expect((await listPages(db, revision)).map((page) => page.slug)).toEqual(SLUGS);
    // Every model call ran on the org's model and its own key, decrypted inside the activity.
    expect([...keys]).toEqual([`${ORG_MODEL} ${ORG_KEY}`]);
    // One token to read the head at preflight, and one minted again at clone
    // time through a fresh walk of the org's installations (which installation
    // covers a private repository can change at any time); every later activity
    // found the checkout in the cache.
    expect(minted).toEqual([INSTALLATION, INSTALLATION]);
    // Served through ORG's Workspace entry, never the shared public pointer.
    expect(
      await query(
        sql`SELECT published_revision_id FROM workspace_repos WHERE repo_id = ${repo.repoId}`,
      ),
    ).toEqual([{ published_revision_id: revision.revisionId }]);
    expect(await publishedPointer(repo.repoId)).toBeNull();

    // No token and no key ever entered workflow history.
    const history = historyText(await env.client.workflow.getHandle(workflowId).fetchHistory());
    expect(history).toContain(INSTALLATION); // the job is there, decoded
    expect(history).not.toContain("ghs_");
    expect(history).not.toContain(ORG_KEY);
    expect(history).not.toContain(config.llm.platform.apiKey);
  }, 60_000);

  it("asks the Organization to fix its own rejected key, but never the Platform Key", async () => {
    const own = await addRepo("own-key", "private");
    const shared = await addRepo("platform-key");
    // The real OpenRouter adapter, answering as OpenRouter does for a key it rejects.
    const { fetch, requests } = openRouterFetch({
      status: 401,
      body: openRouterErrorBody(401, "No auth credentials found"),
    });
    const activities = activitiesWith(createOpenRouterModelFactory({ fetch }));
    minted.length = 0;

    // planOutline fails at its model call, before any claim-checked write.
    const orgKey = await failureOf(
      new MockActivityEnvironment().run(
        activities.planOutline,
        jobFor(own, {
          revisionOrgId: ORG,
          installationId: INSTALLATION,
          model: { provider: "openrouter", modelId: ORG_MODEL, keySource: "org", orgId: ORG },
          generatorVersion: generatorVersionFor("openrouter", ORG_MODEL),
        }),
      ),
    );
    const platformKey = await failureOf(
      new MockActivityEnvironment().run(activities.planOutline, jobFor(shared)),
    );

    expect(orgKey.type).toBe(FAILURE_TYPE.userFixable);
    expect(orgKey.details).toEqual([{ reason: "llm_invalid_key" }]);
    expect(orgKey.message).toBe(USER_FIXABLE_MESSAGES.llm_invalid_key);
    expect(platformKey.type).toBe(FAILURE_TYPE.llmPlatform);
    expect(platformKey.nonRetryable).toBe(true);
    // Each call went out once, with the key of whoever pays for it.
    expect(requests.map((request) => request.headers.get("authorization"))).toEqual([
      `Bearer ${ORG_KEY}`,
      `Bearer ${config.llm.platform.apiKey}`,
    ]);
    // The private checkout's token was minted at clone time.
    expect(minted).toEqual([INSTALLATION]);
  }, 60_000);

  it("sends the Platform Key's calls to Bedrock when set to it, and an Organization's never", async () => {
    const shared = await addRepo("bedrock-platform");
    const own = await addRepo("bedrock-org", "private");
    const calls: string[] = [];
    const recording =
      (name: string): ModelFactory =>
      (modelId, apiKey) => {
        calls.push(`${name} ${modelId} ${apiKey}`);
        return failingModel(new Error("model call reached"));
      };
    const platform = {
      provider: "bedrock",
      model: "zai.glm-4.7-flash",
      apiKey: "bedrock-test-key",
      region: "eu-north-1",
    } as const;
    const activities = createActivities({
      db,
      config: { ...config, llm: { ...config.llm, platform } },
      github,
      repoCache,
      modelFactory: recording("openrouter"),
      bedrockModelFactory: recording("bedrock"),
      mermaid,
      gitUrlFor,
    });

    await expect(
      new MockActivityEnvironment().run(
        activities.planOutline,
        jobFor(shared, {
          model: { provider: "bedrock", modelId: "zai.glm-4.7-flash", keySource: "platform" },
          generatorVersion: generatorVersionFor("bedrock", "zai.glm-4.7-flash"),
        }),
      ),
    ).rejects.toThrow("model call reached");
    await expect(
      new MockActivityEnvironment().run(
        activities.planOutline,
        jobFor(own, {
          revisionOrgId: ORG,
          installationId: INSTALLATION,
          model: { provider: "openrouter", modelId: ORG_MODEL, keySource: "org", orgId: ORG },
          generatorVersion: generatorVersionFor("openrouter", ORG_MODEL),
        }),
      ),
    ).rejects.toThrow("model call reached");
    // A job pinned to OpenRouter must not send the Bedrock key to OpenRouter.
    await expect(
      new MockActivityEnvironment().run(activities.planOutline, jobFor(shared)),
    ).rejects.toThrow(/started on the openrouter Platform Key, but the worker now uses bedrock/);

    expect(calls).toEqual([
      "bedrock zai.glm-4.7-flash bedrock-test-key",
      `openrouter ${ORG_MODEL} ${ORG_KEY}`,
    ]);
  }, 60_000);

  it("calls a private job on Clavis's key with the Platform Key, never the Organization's", async () => {
    const own = await addRepo("private-on-clavis", "private");
    const calls: string[] = [];
    const activities = activitiesWith((modelId, apiKey) => {
      calls.push(`${modelId} ${apiKey}`);
      return failingModel(new Error("model call reached"));
    });
    minted.length = 0;

    // ORG has an LLM Configuration, but this job was resolved on Clavis's key: its payer is
    // the job's, decided at preflight, not whatever the Organization holds now.
    await expect(
      new MockActivityEnvironment().run(
        activities.planOutline,
        jobFor(own, {
          revisionOrgId: ORG,
          installationId: INSTALLATION,
          model: {
            provider: "openrouter",
            modelId: config.llm.platform.model,
            keySource: "platform",
          },
          generatorVersion: generatorVersionFor("openrouter", config.llm.platform.model),
        }),
      ),
    ).rejects.toThrow("model call reached");

    expect(calls).toEqual([`${config.llm.platform.model} ${config.llm.platform.apiKey}`]);
    expect(calls.join("\n")).not.toContain(ORG_KEY);
    // The private checkout's token was minted at clone time, as for any private job.
    expect(minted).toEqual([INSTALLATION]);
  }, 60_000);

  it("refuses a Bedrock job on a worker that has no Bedrock factory", async () => {
    const shared = await addRepo("bedrock-missing");
    const platform = {
      provider: "bedrock",
      model: "zai.glm-4.7-flash",
      apiKey: "bedrock-test-key",
      region: "eu-north-1",
    } as const;
    const activities = activitiesWith(
      () => {
        throw new Error("OpenRouter must not be used");
      },
      { ...config, llm: { ...config.llm, platform } },
    );

    await expect(
      new MockActivityEnvironment().run(
        activities.planOutline,
        jobFor(shared, {
          model: { provider: "bedrock", modelId: "zai.glm-4.7-flash", keySource: "platform" },
          generatorVersion: generatorVersionFor("bedrock", "zai.glm-4.7-flash"),
        }),
      ),
    ).rejects.toThrow(/no Bedrock model factory/);
  }, 60_000);

  it("finishes the run a lost preflight attempt started when a later attempt fails", async () => {
    const repo = await addRepo("orphan");
    const activities = activitiesWith(() => routedModel(wikiRoute()));
    let attempts = 0;

    const result = await runWorkflow(
      {
        ...activities,
        preflight: async (input) => {
          attempts += 1;
          if (attempts === 1) {
            // This attempt claims the revision and records its run, and is
            // then lost before it reports back (a crashed worker, say).
            await activities.preflight(input);
            throw new Error("the worker lost its connection to Temporal");
          }
          throw userFixable("source_unavailable");
        },
      },
      { orgId: ORG, repoId: repo.repoId, trigger: "add", userId: USER },
    );

    expect(attempts).toBe(2);
    expect(result).toEqual({
      outcome: "failed",
      revisionId: null,
      failure: {
        kind: "user_fixable",
        reason: "source_unavailable",
        message: USER_FIXABLE_MESSAGES.source_unavailable,
        detail: null,
      },
    });
    // Finished, not left "running", where it would count against the quota for
    // good: finalizeFailure found it by its execution id.
    expect(await runStatuses(repo.repoId)).toEqual(["failed"]);
    // With the failure the workflow recorded, at the step it never got past.
    expect(await runFailures(repo.repoId)).toStrictEqual([
      {
        kind: "user_fixable",
        reason: "source_unavailable",
        message: USER_FIXABLE_MESSAGES.source_unavailable,
        step: "preflight",
      },
    ]);
    // The member is told why, with no revision to point at.
    expect(await notificationsFor(repo.repoId)).toEqual([
      {
        type: "generation.failed",
        outcome: "failed",
        revisionId: null,
        failure: {
          kind: "user_fixable",
          reason: "source_unavailable",
          message: USER_FIXABLE_MESSAGES.source_unavailable,
        },
      },
    ]);
  }, 60_000);

  it("keeps a transient failure outside the model retryable", async () => {
    const outage = new Error("git fetch failed: Could not resolve host: github.com");
    const unreachable: RepoCache = {
      ensureCheckout: () => Promise.reject(outage),
      readMeta: () => Promise.resolve(null),
      pathFor: (repoId, commitSha) => join(scratch, "cache", repoId, commitSha),
      evict: () => Promise.resolve(),
      purgeRepo: () => Promise.resolve(),
      sweep: () => Promise.resolve({ evicted: [], totalBytes: 0 }),
      startIdleSweeper: () => () => undefined,
    };
    const activities = createActivities({
      db,
      config,
      github,
      repoCache: unreachable,
      modelFactory: () => routedModel(wikiRoute()),
      mermaid,
      gitUrlFor,
    });
    const job = jobFor({
      repoId: "00000000-0000-4000-8000-000000000000",
      fullName: "acme/unreachable",
      sha: "b".repeat(40),
    });

    const thrown = await new MockActivityEnvironment()
      .run(activities.acquireSource, job)
      .catch((error: unknown) => error);

    // A network blip must reach the RetryPolicy as an ordinary error, not as
    // one of the non-retryable failure types.
    expect(thrown).toBe(outage);
  }, 60_000);

  it("fails a private clone user-fixable when the grant was revoked after preflight", async () => {
    const repo = await addRepo("revoked-after-preflight", "private");
    // Preflight read the repository through INSTALLATION; the grant goes before the clone.
    granted.delete(repo.fullName);
    minted.length = 0;
    const activities = activitiesWith(() => {
      throw new Error("a clone that cannot start must not reach the model");
    });

    const failure = await failureOf(
      new MockActivityEnvironment().run(
        activities.acquireSource,
        jobFor(repo, {
          revisionOrgId: ORG,
          installationId: INSTALLATION,
          model: { provider: "openrouter", modelId: ORG_MODEL, keySource: "org", orgId: ORG },
          generatorVersion: generatorVersionFor("openrouter", ORG_MODEL),
        }),
      ),
    );

    expect(failure.type).toBe(FAILURE_TYPE.userFixable);
    expect(failure.nonRetryable).toBe(true);
    expect(failure.details).toEqual([{ reason: "source_unavailable" }]);
    expect(failure.message).toBe(USER_FIXABLE_MESSAGES.source_unavailable);
    // The cause names the installations asked, for the revision row's diagnostics.
    expect(failure.cause).toBeInstanceOf(SourceUnavailableError);
    expect(failure.cause?.message).toContain(`installation ${INSTALLATION} cannot see it`);
    expect(minted).toEqual([]);
    expect(await repoCache.readMeta(repo.repoId, repo.sha)).toBeNull();
  }, 60_000);
});
