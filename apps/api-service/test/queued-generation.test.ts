import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { defaultPayloadConverter, type Client, type WorkflowHandle } from "@temporalio/client";
import { historyToJSON } from "@temporalio/common/lib/proto-utils.js";
import { TestWorkflowEnvironment } from "@temporalio/testing";
import { bundleWorkflowCode, Worker, type WorkflowBundleWithSourceMap } from "@temporalio/worker";
import type {
  MemberGenerationInput,
  GenerationQueue,
  GenerationRequest,
} from "../src/generation/job.js";
import {
  createGenerationStarter,
  GENERATION_EXECUTION_TIMEOUT_MS,
} from "../src/temporal/client.js";
import {
  generationWorkflowId,
  queuedGenerationWorkflowId,
  TASK_QUEUE,
} from "../src/temporal/ids.js";
import {
  historyText,
  HISTORIES_DIR,
  machineTraces,
  scrubHistory,
  secretsIn,
} from "./helpers/histories.js";

/**
 * The real queue, and a stand-in generateWiki that runs until it is signalled, so each test
 * decides when the running Generation ends. CLAVIS_CAPTURE_HISTORIES=<label> also records the
 * queue's history for the replay guard, as test/capture-histories.test.ts does for generateWiki.
 */
const WORKFLOWS = fileURLToPath(new URL("./fixtures/queue-workflows.ts", import.meta.url));
const LABEL = process.env.CLAVIS_CAPTURE_HISTORIES ?? "";

let env: TestWorkflowEnvironment;
let bundle: WorkflowBundleWithSourceMap;

beforeAll(async () => {
  env = await TestWorkflowEnvironment.createTimeSkipping();
  bundle = await bundleWorkflowCode({ workflowsPath: WORKFLOWS });
}, 120_000);

afterAll(async () => {
  await env?.teardown();
}, 120_000);

function createWorker(environment: TestWorkflowEnvironment = env): Promise<Worker> {
  return Worker.create({
    connection: environment.nativeConnection,
    taskQueue: TASK_QUEUE,
    workflowBundle: bundle,
  });
}

/** The arguments an execution was started with: the first event's payloads. */
async function argumentsOf(
  workflowId: string,
  runId: string,
  client: Client = env.client,
): Promise<unknown[]> {
  const history = await client.workflow.getHandle(workflowId, runId).fetchHistory();
  const payloads = history.events?.[0]?.workflowExecutionStartedEventAttributes?.input?.payloads;
  if (payloads === undefined || payloads === null) throw new Error(`${workflowId} has no input`);
  return payloads.map((payload) => defaultPayloadConverter.fromPayload(payload));
}

/** The input an execution was started with: its first argument. */
async function startedWith(
  workflowId: string,
  runId: string,
  client: Client = env.client,
): Promise<unknown> {
  return (await argumentsOf(workflowId, runId, client))[0];
}

/**
 * Waits until the queue's current run has tried to start the fresh run, been refused while the
 * running Generation holds the id, and waits on its timer. Ending the running Generation before
 * that refusal would let the queue's first try succeed with the asks that had come by then,
 * leaving the others for the run after it.
 */
async function waitsOnItsTimer(queue: WorkflowHandle): Promise<void> {
  await vi.waitFor(
    async () => {
      const events = (await queue.fetchHistory()).events ?? [];
      expect(events.some((event) => event.timerStartedEventAttributes)).toBe(true);
    },
    { timeout: 30_000 },
  );
}

/** Writes the queue's history for the replay guard, never over an existing file. */
async function capture(workflowId: string, name: string): Promise<void> {
  const history = await env.client.workflow.getHandle(workflowId).fetchHistory();
  const json = JSON.parse(historyToJSON(history)) as unknown;
  scrubHistory(json);
  const text = historyText(json);
  expect({ secrets: secretsIn(text), traces: machineTraces(text) }).toEqual({
    secrets: [],
    traces: [],
  });
  writeFileSync(join(HISTORIES_DIR, `${name}.json`), `${JSON.stringify(json, null, 2)}\n`, {
    flag: "wx",
  });
}

describe("queuedGeneration", () => {
  it("starts one fresh Generation for every member who asked, once the running one ends", async () => {
    const worker = await createWorker();
    const starter = createGenerationStarter(env.client);
    const added: MemberGenerationInput = {
      orgId: "org_queue",
      repoId: "repo_queue",
      trigger: "add",
      userId: "user_a",
    };
    const generation = generationWorkflowId(added.orgId, added.repoId);
    const queueId = queuedGenerationWorkflowId(added.orgId, added.repoId);

    await worker.runUntil(async () => {
      expect(await starter.start(added)).toEqual({ workflowId: generation, started: true });
      const { runId: firstRun } = await env.client.workflow.getHandle(generation).describe();
      const first = env.client.workflow.getHandle(generation, firstRun);

      // Three asks while it runs, from two members: each joins the queue, none starts a run.
      for (const userId of ["user_b", "user_c", "user_b"]) {
        expect(await starter.start({ ...added, trigger: "refresh", userId })).toEqual({
          workflowId: generation,
          started: false,
        });
      }
      const queue = env.client.workflow.getHandle(queueId);
      await waitsOnItsTimer(queue);
      expect((await queue.describe()).status.name).toBe("RUNNING");
      expect((await env.client.workflow.getHandle(generation).describe()).runId).toBe(firstRun);

      await first.signal("finishGeneration");
      expect(await first.result()).toEqual(added);
      await queue.result();

      // A second run under the same id. Time skipped while the test awaited the queue, so the
      // stand-in, which nothing ends, may already have run into its execution timeout.
      const fresh = await env.client.workflow.getHandle(generation).describe();
      expect(fresh.runId).not.toBe(firstRun);
      expect(fresh.parentExecution?.workflowId).toBe(queueId);
      expect(await startedWith(generation, fresh.runId)).toEqual({
        orgId: "org_queue",
        repoId: "repo_queue",
        trigger: "refresh",
        userId: "user_b",
        requestedBy: ["user_c"],
      });
      // The API's backstop holds for the fresh run too.
      const timeout = fresh.raw.executionConfig?.workflowExecutionTimeout;
      expect(Number(timeout?.seconds)).toBe(12 * 60 * 60);

      if (LABEL !== "") await capture(queueId, `${LABEL}-queued-generation`);
    });
  }, 120_000);

  it("starts the fresh run for the requests it carried and the one it is sent", async () => {
    const worker = await createWorker();
    const queue: GenerationQueue = {
      orgId: "org_carried",
      repoId: "repo_carried",
      generationWorkflowId: generationWorkflowId("org_carried", "repo_carried"),
      executionTimeoutMs: GENERATION_EXECUTION_TIMEOUT_MS,
    };
    const carried: GenerationRequest[] = [
      { userId: "user_a", trigger: "add" },
      { userId: "user_b", trigger: "refresh" },
    ];
    const queueId = queuedGenerationWorkflowId(queue.orgId, queue.repoId);

    await worker.runUntil(async () => {
      // As a run that continued as new starts: its requests as input, and one more signalled.
      const handle = await env.client.workflow.signalWithStart("queuedGeneration", {
        taskQueue: TASK_QUEUE,
        workflowId: queueId,
        args: [queue, carried],
        signal: "generationRequested",
        signalArgs: [{ userId: "user_c", trigger: "refresh" } satisfies GenerationRequest],
      });
      // Nothing holds the id, so the queue's first try starts the fresh run.
      await handle.result();

      const fresh = await env.client.workflow.getHandle(queue.generationWorkflowId).describe();
      expect(fresh.parentExecution?.workflowId).toBe(queueId);
      expect(await startedWith(queue.generationWorkflowId, fresh.runId)).toEqual({
        orgId: "org_carried",
        repoId: "repo_carried",
        trigger: "add",
        userId: "user_a",
        requestedBy: ["user_b", "user_c"],
      });
    });
  }, 120_000);

  it("hands a long wait's requests to a run of its own, one per member, and starts one fresh run for them", async () => {
    // A server of its own: once time skipping has run a workflow into its execution timeout, as
    // the tests above can, the 1.23 test server skips no more time, and this test skips hours.
    const own = await TestWorkflowEnvironment.createTimeSkipping();
    try {
      const worker = await createWorker(own);
      const starter = createGenerationStarter(own.client);
      const running: MemberGenerationInput = {
        orgId: "org_long",
        repoId: "repo_long",
        trigger: "add",
        userId: "user_running",
      };
      const generation = generationWorkflowId(running.orgId, running.repoId);
      const queueId = queuedGenerationWorkflowId(running.orgId, running.repoId);

      await worker.runUntil(async () => {
        expect(await starter.start(running)).toEqual({ workflowId: generation, started: true });
        const { runId: firstRun } = await own.client.workflow.getHandle(generation).describe();
        const first = own.client.workflow.getHandle(generation, firstRun);
        // Two members, each asking twice: a member's second ask adds nothing to the one waiting.
        const asks: GenerationRequest[] = [
          { userId: "user_a", trigger: "refresh" },
          { userId: "user_b", trigger: "add" },
          { userId: "user_a", trigger: "add" },
          { userId: "user_b", trigger: "refresh" },
        ];
        for (const ask of asks) {
          expect(await starter.start({ ...running, ...ask })).toEqual({
            workflowId: generation,
            started: false,
          });
        }
        const queue = own.client.workflow.getHandle(queueId);
        await waitsOnItsTimer(queue);
        const { runId: waitingRun } = await queue.describe();

        // The running Generation holds the id for seven hours (within its twelve-hour backstop).
        await own.sleep("7 hours");

        // Past six hours of waiting, the queue's run continued as new with what it held.
        const continued = await queue.describe();
        expect(continued.runId).not.toBe(waitingRun);
        expect(continued.status.name).toBe("RUNNING");
        const waited = await own.client.workflow.getHandle(queueId, waitingRun).fetchHistory();
        expect(
          waited.events?.at(-1)?.workflowExecutionContinuedAsNewEventAttributes?.newExecutionRunId,
        ).toBe(continued.runId);
        // It keeps the backstop the API gave the first run.
        const runTimeout = continued.raw.executionConfig?.workflowRunTimeout;
        expect(Number(runTimeout?.seconds)).toBe(13 * 60 * 60);
        expect(await argumentsOf(queueId, continued.runId, own.client)).toEqual([
          {
            orgId: "org_long",
            repoId: "repo_long",
            generationWorkflowId: generation,
            executionTimeoutMs: GENERATION_EXECUTION_TIMEOUT_MS,
          },
          [
            { userId: "user_a", trigger: "refresh" },
            { userId: "user_b", trigger: "add" },
          ],
        ]);
        // Still the first Generation: the continued queue was refused too, and waits.
        expect((await own.client.workflow.getHandle(generation).describe()).runId).toBe(firstRun);

        await first.signal("finishGeneration");
        expect(await first.result()).toEqual(running);
        await queue.result();

        const fresh = await own.client.workflow.getHandle(generation).describe();
        expect(fresh.runId).not.toBe(firstRun);
        expect(fresh.parentExecution?.runId).toBe(continued.runId);
        expect(await startedWith(generation, fresh.runId, own.client)).toEqual({
          orgId: "org_long",
          repoId: "repo_long",
          trigger: "refresh",
          userId: "user_a",
          requestedBy: ["user_b"],
        });
      });
    } finally {
      await own.teardown();
    }
  }, 120_000);
});
