import { ApplicationFailure } from "@temporalio/activity";
import { TestWorkflowEnvironment } from "@temporalio/testing";
import { Runtime } from "@temporalio/worker";
import { generateText } from "ai";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { parseWorkerConfig } from "../src/config.js";
import { toActivityFailure } from "../src/generation/failures.js";
import { createOpenRouterModelFactory } from "../src/llm/models.js";
import type { Activities } from "../src/temporal/activities.js";
import { generationWorkflowId, TASK_QUEUE } from "../src/temporal/ids.js";
import { createRedactingLogger } from "../src/temporal/logger.js";
import { runWorker } from "../src/temporal/worker.js";
import type { generateWiki } from "../src/temporal/workflows/index.js";
import { openRouterErrorBody, openRouterFetch } from "./helpers/openrouter-fetch.js";

// Strings that must never reach the worker's log: the provider's answer, the prompt
// (it quotes private source code) and the key.
const BODY_MARKER = "BODY_MARKER_7f3a";
const PROMPT_MARKER = "PROMPT_MARKER_9e2b";
const KEY_MARKER = "KEY_MARKER_51aa";
const MARKERS = [BODY_MARKER, PROMPT_MARKER, KEY_MARKER];

const CHAT_URL = "https://openrouter.ai/api/v1/chat/completions";

/** Everything the logger writes to stderr while `run` runs, one string per write. */
async function captureStderr(run: () => Promise<void> | void): Promise<string[]> {
  const writes: string[] = [];
  const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    writes.push(String(chunk));
    return true;
  });
  try {
    await run();
  } finally {
    spy.mockRestore();
  }
  return writes;
}

function expectNoMarker(lines: string[]): void {
  for (const marker of MARKERS) {
    for (const line of lines) expect(line).not.toContain(marker);
  }
}

/**
 * A real model call through the real OpenRouter adapter, answered 503 by the stand-in
 * with the upstream's error and a body that echoes the prompt, thrown the way every
 * activity throws (toActivityFailure: a transient error is rethrown as it is).
 */
async function failingModelCall(keySource: "platform" | "org", status = 503): Promise<never> {
  const { fetch } = openRouterFetch({
    status,
    body: openRouterErrorBody(status, "Provider returned error", {
      provider_name: "Venice",
      raw: JSON.stringify({ error: { message: "upstream overloaded" }, echo: BODY_MARKER }),
    }),
  });
  const model = createOpenRouterModelFactory({ fetch })(
    "qwen/qwen3-235b-a22b-2507",
    `sk-or-v1-${KEY_MARKER}`,
  );
  try {
    await generateText({
      model,
      prompt: `${PROMPT_MARKER} export const secret = 1;`,
      maxRetries: 0,
      abortSignal: AbortSignal.timeout(5_000),
    });
  } catch (error) {
    throw toActivityFailure(error, { keySource });
  }
  throw new Error("the model call did not fail");
}

async function thrownBy(call: () => Promise<unknown>): Promise<unknown> {
  try {
    await call();
  } catch (error) {
    return error;
  }
  throw new Error("nothing was thrown");
}

describe("createRedactingLogger", () => {
  it("prints a failed model call's error as one line, without body, headers or prompt", async () => {
    const error = await thrownBy(() => failingModelCall("platform"));
    const logger = createRedactingLogger();

    const lines = await captureStderr(() => {
      logger.warn("Activity failed", { activityType: "generatePage", error, durationMs: 60 });
    });

    expect(lines).toHaveLength(1);
    const [line] = lines as [string];
    expect(line).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z \[WARN\] Activity failed \{/);
    expect(line.endsWith("}\n")).toBe(true);
    expect(line.slice(0, -1)).not.toContain("\n");
    for (const kept of [
      "activityType: 'generatePage'",
      "name: 'AI_APICallError'",
      "message: '[Venice] upstream overloaded'",
      "statusCode: 503",
      `url: '${CHAT_URL}'`,
      "isRetryable: true",
      "durationMs: 60",
    ]) {
      expect(line).toContain(kept);
    }
    expectNoMarker(lines);
  });

  it("prints a wrapped failure's whole cause chain, redacted", async () => {
    const error = await thrownBy(() => failingModelCall("org", 401));
    expect(error).toBeInstanceOf(ApplicationFailure);
    const logger = createRedactingLogger();

    const lines = await captureStderr(() => {
      logger.warn("Activity failed", { error });
    });

    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("name: 'ApplicationFailure'");
    expect(lines[0]).toContain("OpenRouter rejected this organization's API key");
    expect(lines[0]).toContain("type: 'UserFixable', nonRetryable: true");
    expect(lines[0]).toContain("cause: { name: 'AI_APICallError'");
    expect(lines[0]).toContain("statusCode: 401");
    expectNoMarker(lines);
  });

  it("prints a dropped connection's cause", async () => {
    // What undici throws when the connection drops. The AI SDK wraps its cause in an
    // APICallError with no status, which toActivityFailure rethrows for a retry.
    const reset = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
    const model = createOpenRouterModelFactory({
      fetch: () => Promise.reject(new TypeError("fetch failed", { cause: reset })),
    })("qwen/qwen3-235b-a22b-2507", `sk-or-v1-${KEY_MARKER}`);
    const error = await thrownBy(async () => {
      try {
        await generateText({
          model,
          prompt: PROMPT_MARKER,
          maxRetries: 0,
          abortSignal: AbortSignal.timeout(5_000),
        });
      } catch (thrown) {
        throw toActivityFailure(thrown, { keySource: "platform" });
      }
    });
    const logger = createRedactingLogger();

    const lines = await captureStderr(() => {
      logger.warn("Activity failed", { error });
    });

    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(
      "error: { name: 'AI_APICallError', message: 'Cannot connect to API: read ECONNRESET', " +
        `url: '${CHAT_URL}', isRetryable: true, cause: { name: 'Error', message: 'read ECONNRESET'`,
    );
    expectNoMarker(lines);
  });

  it("prints everything the redaction kept, however deep the cause chain", async () => {
    // util.inspect's default depth (2) would print the innermost cause as [Object].
    const reset = new Error("read ECONNRESET");
    const network = new TypeError("fetch failed", { cause: reset });
    const failure = ApplicationFailure.create({
      message: "outer",
      nonRetryable: true,
      cause: network,
    });
    const logger = createRedactingLogger();

    const lines = await captureStderr(() => {
      logger.warn("Activity failed", { error: failure });
    });

    expect(lines[0]).toContain("cause: { name: 'Error', message: 'read ECONNRESET'");
  });

  it("prints an entry without metadata as time, level and message", async () => {
    const logger = createRedactingLogger();

    const lines = await captureStderr(() => {
      logger.info("Worker state changed");
    });

    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^\S+Z \[INFO\] Worker state changed\n$/);
  });

  it("drops entries below its level (INFO by default)", async () => {
    const lines = await captureStderr(() => {
      createRedactingLogger().debug("Activity started", { activityType: "preflight" });
      createRedactingLogger("DEBUG").debug("Activity started", { activityType: "preflight" });
    });

    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("[DEBUG] Activity started { activityType: 'preflight' }");
  });

  it("never throws, even when the metadata cannot be read", async () => {
    // Temporal logs "Activity failed" in a finally block: a logger that threw there
    // would replace the activity's own error.
    const meta = {
      error: {
        get detail(): never {
          throw new Error("unreadable");
        },
      },
    };
    const logger = createRedactingLogger();

    const lines = await captureStderr(() => {
      expect(() => {
        logger.warn("Activity failed", meta);
      }).not.toThrow();
    });

    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("[WARN] Activity failed [metadata could not be redacted: Error]\n");
  });
});

describe("the worker with the redacting logger installed", () => {
  // Runtime.install works once per process, and only before anything has touched
  // Runtime.instance() (TestWorkflowEnvironment does). Vitest isolates every test
  // file (its default, which vitest.config.ts keeps), and nothing above in this file
  // creates the Runtime: the logger tests never open a connection or a worker.
  let env: TestWorkflowEnvironment;

  beforeAll(async () => {
    Runtime.install({ logger: createRedactingLogger() });
    env = await TestWorkflowEnvironment.createTimeSkipping();
  }, 120_000);

  afterAll(async () => {
    await env?.teardown();
  }, 120_000);

  it("logs a failed activity's AI SDK error without its body, headers or prompt", async () => {
    let attempts = 0;
    const activities: Activities = {
      // The first attempt fails like a model call whose upstream is overloaded; the
      // retry finds the revision already published, so the workflow ends there.
      preflight: async () => {
        attempts += 1;
        if (attempts === 1) await failingModelCall("platform");
        return { kind: "cache_hit", revisionId: "rev-cached" };
      },
      acquireSource: () => Promise.resolve(),
      planOutline: () => Promise.resolve({ pages: [] }),
      generatePage: () => Promise.resolve(),
      assembleArtifacts: () => Promise.resolve(),
      publish: () => Promise.resolve(),
      finalizeSuccess: () => Promise.resolve(),
      finalizeFailure: () => Promise.resolve(),
    };
    const shutdown = new AbortController();

    const lines = await captureStderr(async () => {
      const running = runWorker(parseWorkerConfig(process.env), activities, {
        signal: shutdown.signal,
        connection: env.nativeConnection,
      });
      try {
        const result = await Promise.race([
          env.client.workflow.execute<typeof generateWiki>("generateWiki", {
            taskQueue: TASK_QUEUE,
            workflowId: generationWorkflowId("org-logger-test", "repo-logger-test"),
            args: [
              {
                orgId: "org-logger-test",
                repoId: "repo-logger-test",
                trigger: "add",
                userId: "u1",
              },
            ],
          }),
          running.then(() => Promise.reject(new Error("runWorker returned before the workflow"))),
        ]);
        expect(result).toEqual({ outcome: "cache_hit", revisionId: "rev-cached", failure: null });
      } finally {
        shutdown.abort();
      }
      await running;
    });

    const failed = lines.filter((line) => line.includes("[WARN] Activity failed"));
    expect(failed).toHaveLength(1);
    expect(failed[0]).toContain("activityType: 'preflight'");
    expect(failed[0]).toContain("name: 'AI_APICallError'");
    expect(failed[0]).toContain("statusCode: 503");
    expect(failed[0]).toContain(`url: '${CHAT_URL}'`);
    expectNoMarker(lines);
  }, 60_000);
});
