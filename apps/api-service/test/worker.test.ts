import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { TestWorkflowEnvironment } from "@temporalio/testing";
import { NativeConnection } from "@temporalio/worker";
import { parseWorkerConfig } from "../src/config.js";
import type { Activities } from "../src/temporal/activities.js";
import { generationWorkflowId, TASK_QUEUE } from "../src/temporal/ids.js";
import { drainOnSignals, runWorker } from "../src/temporal/worker.js";
import type { generateWiki } from "../src/temporal/workflows/index.js";

let env: TestWorkflowEnvironment;

beforeAll(async () => {
  env = await TestWorkflowEnvironment.createTimeSkipping();
}, 120_000);

afterAll(async () => {
  await env?.teardown();
}, 120_000);

const config = parseWorkerConfig(process.env);

/**
 * Activities for a repository whose revision is already published: preflight
 * answers cache_hit, so the generation stops there. Every other Activity
 * resolves trivially — what a cache hit runs is the workflow's business
 * (generation-workflow.test.ts); this file tests only that the worker runs it.
 */
function cacheHitActivities(preflightWorkflowIds: string[]): Activities {
  return {
    preflight: (input) => {
      preflightWorkflowIds.push(input.workflowId);
      return Promise.resolve({ kind: "cache_hit", revisionId: "rev-cached" });
    },
    acquireSource: () => Promise.resolve(),
    planOutline: () => Promise.resolve({ pages: [] }),
    generatePage: () => Promise.resolve(),
    assembleArtifacts: () => Promise.resolve(),
    publish: () => Promise.resolve(),
    finalizeSuccess: () => Promise.resolve(),
    finalizeFailure: () => Promise.resolve(),
  };
}

describe("runWorker", () => {
  it("runs generateWiki, bundled from the workflows directory, on the clavis task queue", async () => {
    const preflightWorkflowIds: string[] = [];
    const shutdown = new AbortController();
    const running = runWorker(config, cacheHitActivities(preflightWorkflowIds), {
      signal: shutdown.signal,
      connection: env.nativeConnection,
    });
    const workflowId = generationWorkflowId("org-worker-test", "repo-worker-test");
    try {
      const result = await Promise.race([
        env.client.workflow.execute<typeof generateWiki>("generateWiki", {
          taskQueue: TASK_QUEUE,
          workflowId,
          args: [
            { orgId: "org-worker-test", repoId: "repo-worker-test", trigger: "add", userId: "u1" },
          ],
        }),
        // Fails fast, with the bundler's error, instead of waiting for a
        // workflow that no worker will ever pick up.
        running.then(() => Promise.reject(new Error("runWorker returned before the workflow"))),
      ]);
      expect(result).toEqual({ outcome: "cache_hit", revisionId: "rev-cached", failure: null });
      expect(preflightWorkflowIds).toEqual([workflowId]);
    } finally {
      shutdown.abort();
    }
    await expect(running).resolves.toBeUndefined();
  }, 60_000);

  it("stops straight away when the signal has already aborted, leaving a borrowed connection open", async () => {
    const shutdown = new AbortController();
    shutdown.abort();
    await runWorker(config, cacheHitActivities([]), {
      signal: shutdown.signal,
      connection: env.nativeConnection,
    });
    // The test environment opened this connection, so it must still work.
    await expect(env.nativeConnection.workflowService.getSystemInfo({})).resolves.toBeDefined();
  }, 60_000);

  it("closes the connection it dialled itself once the worker has stopped", async () => {
    // A pass-through spy: the connection really closes.
    const close = vi.spyOn(NativeConnection.prototype, "close");
    try {
      const shutdown = new AbortController();
      shutdown.abort();
      await runWorker({ ...config, temporalAddress: env.address }, cacheHitActivities([]), {
        signal: shutdown.signal,
      });
      expect(close).toHaveBeenCalledOnce();
    } finally {
      close.mockRestore();
    }
  }, 60_000);
});

describe("drainOnSignals", () => {
  it("drains on the first SIGINT or SIGTERM and keeps listening, so a repeat cannot end the process", () => {
    for (const first of ["SIGINT", "SIGTERM"] as const) {
      // A stand-in for `process`: a signal event emitted in this process would
      // also reach Temporal's runtime handler, which then stops every worker
      // the process starts.
      const target = new EventEmitter();
      const shutdown = new AbortController();
      const received: string[] = [];
      const remove = drainOnSignals(shutdown, {
        target,
        onSignal: (signal) => received.push(signal),
      });

      target.emit(first);
      expect(shutdown.signal.aborted).toBe(true);
      // Still listening: a signal that finds no listener ends the process
      // (tsx's preloaded handler, or Node's default), mid-drain.
      expect(target.listenerCount("SIGINT")).toBe(1);
      expect(target.listenerCount("SIGTERM")).toBe(1);

      target.emit("SIGINT");
      target.emit("SIGTERM");
      expect(received).toEqual([first]);

      remove();
      expect(target.listenerCount("SIGINT")).toBe(0);
      expect(target.listenerCount("SIGTERM")).toBe(0);
    }
  });
});

describe("the worker entrypoint (src/temporal/main.ts)", () => {
  it("boots under tsx from the worker's own variables and drains on SIGTERM", async (ctx) => {
    const cacheDir = mkdtempSync(join(tmpdir(), "clavis-worker-cache-"));
    const child = spawn(process.execPath, ["--import", "tsx", "src/temporal/main.ts"], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: {
        ...process.env,
        TEMPORAL_ADDRESS: env.address,
        REPO_CACHE_DIR: cacheDir,
        // Present but blank, so a developer's .env cannot fill them in: the
        // worker must start without any API-only variable.
        BETTER_AUTH_SECRET: "",
        BETTER_AUTH_URL: "",
        GITHUB_CLIENT_ID: "",
        GITHUB_CLIENT_SECRET: "",
        GITHUB_APP_SLUG: "",
        PORT: "",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
    // Not a `finally`: Vitest abandons a test that times out, so its finally
    // never runs and the child would keep polling the test server.
    ctx.onTestFinished(async () => {
      child.kill("SIGKILL");
      await exited;
      rmSync(cacheDir, { recursive: true, force: true });
    });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));

    // Temporal's own log line: the bundle built under tsx and the worker polls.
    await expect
      .poll(() => output, { timeout: 45_000, interval: 200 })
      .toMatch(/Worker state changed.*RUNNING/);
    ctx.skip(
      process.platform === "win32",
      "Windows cannot deliver SIGTERM to a child process — kill() ends it " +
        "outright — so the drain cannot be observed here; CI on Linux runs it",
    );
    child.kill("SIGTERM");
    expect(await exited).toBe(0);
    // main.ts's own listener saw the signal (Temporal's runtime handler alone
    // would stop the worker too), and its cleanup finished before the exit.
    expect(output).toMatch(/worker: SIGTERM received, draining/);
    expect(output).toMatch(/worker: stopped/);
  }, 90_000);
});
