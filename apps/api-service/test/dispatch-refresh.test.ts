import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TestWorkflowEnvironment } from "@temporalio/testing";
import { bundleWorkflowCode, Worker, type WorkflowBundleWithSourceMap } from "@temporalio/worker";
import type {
  DispatchActivities,
  DispatchDecision,
  DispatchItem,
  DispatchOutcome,
} from "../src/temporal/dispatch-activities.js";
import { TASK_QUEUE } from "../src/temporal/ids.js";
import type { DispatchRefreshResult } from "../src/temporal/workflows/dispatch-refresh.js";
import type { StandInActivities, StandInRun } from "./fixtures/dispatch-workflows.js";

/** The real dispatcher, and a stand-in generateWiki whose runs each test decides. */
const WORKFLOWS = fileURLToPath(new URL("./fixtures/dispatch-workflows.ts", import.meta.url));
const MINUTE = 60_000;

let env: TestWorkflowEnvironment;
let bundle: WorkflowBundleWithSourceMap;

beforeAll(async () => {
  env = await TestWorkflowEnvironment.createTimeSkipping();
  bundle = await bundleWorkflowCode({ workflowsPath: WORKFLOWS });
}, 120_000);

afterAll(async () => {
  await env?.teardown();
}, 120_000);

const item = (n: number): DispatchItem => ({
  kind: "public",
  repoId: `repo-${n}`,
  intervalMs: 7 * 24 * 60 * MINUTE,
});

const generate = (due: DispatchItem): DispatchDecision => ({
  action: "generate",
  head: `head-of-${due.repoId}`,
  workflowId: `generate-wiki:platform:${due.repoId}`,
  input: { platform: true, repoId: due.repoId },
  executionTimeoutMs: 12 * 60 * MINUTE,
});

interface Tick {
  items: DispatchItem[];
  concurrency?: number;
  /** Each item's decision, by its place in the list; "throw" fails the inspection. */
  decide?: (item: DispatchItem, n: number) => DispatchDecision | "throw";
  /** Each Generation's run by workflow id. */
  run?: (workflowId: string) => StandInRun;
  /** Runs while the worker polls, before the tick starts. */
  before?: () => Promise<void>;
  /** Runs while the worker polls, once the tick has ended. */
  after?: () => Promise<void>;
}

/** Runs one tick with fake activities; reports what it did and what the activities saw. */
async function tick(options: Tick) {
  const inspected: string[] = [];
  const recorded: DispatchOutcome[] = [];
  const putOff: string[] = [];
  let running = 0;
  let mostRunning = 0;
  const generations: string[] = [];
  const dispatch: DispatchActivities = {
    sweepVisibility: () => Promise.resolve({ checked: 0, quarantined: 0 }),
    listDueItems: () =>
      Promise.resolve({ items: options.items, concurrency: options.concurrency ?? 2 }),
    inspectDueItem: (due) => {
      inspected.push(due.repoId);
      const n = options.items.findIndex((listed) => listed.repoId === due.repoId);
      const decision = (options.decide ?? generate)(due, n);
      if (decision === "throw") return Promise.reject(new Error("the database is unreachable"));
      return Promise.resolve(decision);
    },
    deferDueItem: (due) => {
      putOff.push(due.repoId);
      return Promise.resolve();
    },
    recordDispatchOutcome: (outcome) => {
      recorded.push(outcome);
      return Promise.resolve();
    },
  };
  const standIn: StandInActivities = {
    generationStarted: (workflowId) => {
      generations.push(workflowId);
      running += 1;
      mostRunning = Math.max(mostRunning, running);
      return Promise.resolve(
        options.run?.(workflowId) ?? {
          outcome: "published",
          revisionId: "revision",
          failure: null,
          runMs: 10 * MINUTE,
        },
      );
    },
    generationEnded: () => {
      running -= 1;
      return Promise.resolve();
    },
  };
  const worker = await Worker.create({
    connection: env.nativeConnection,
    taskQueue: TASK_QUEUE,
    workflowBundle: bundle,
    activities: { ...dispatch, ...standIn },
  });
  const result = await worker.runUntil(async () => {
    await options.before?.();
    const ended = await env.client.workflow.execute<() => Promise<DispatchRefreshResult>>(
      "dispatchRefresh",
      { taskQueue: TASK_QUEUE, workflowId: `dispatch-refresh-${crypto.randomUUID()}` },
    );
    await options.after?.();
    return ended;
  });
  return { result, inspected, recorded, putOff, mostRunning, generations };
}

describe("dispatchRefresh", () => {
  it("takes the items in the order given and never runs more than `concurrency` at once", async () => {
    const items = [1, 2, 3, 4, 5].map(item);

    const { result, inspected, recorded, mostRunning } = await tick({ items });

    expect(inspected).toEqual(items.map((due) => due.repoId));
    expect(mostRunning).toBe(2);
    expect(result).toEqual({ inspected: 5, started: 5, left: 0 });
    expect(recorded.map((outcome) => [outcome.item.repoId, outcome.head, outcome.outcome])).toEqual(
      expect.arrayContaining(
        items.map((due) => [due.repoId, `head-of-${due.repoId}`, "published"]),
      ),
    );
  }, 120_000);

  it("starts nothing for an item with nothing to generate, or one deferred", async () => {
    const items = [1, 2, 3].map(item);

    const { result, recorded, generations } = await tick({
      items,
      decide: (due, n) =>
        n === 0 ? { action: "done" } : n === 1 ? { action: "deferred" } : generate(due),
    });

    expect(result).toEqual({ inspected: 3, started: 1, left: 0 });
    expect(generations).toEqual(["generate-wiki:platform:repo-3"]);
    expect(recorded.map((outcome) => outcome.item.repoId)).toEqual(["repo-3"]);
  }, 120_000);

  it("records a repository whose Generation is already running as running, and starts no other", async () => {
    const items = [item(99)];

    const { recorded, generations } = await tick({
      items,
      run: (workflowId) =>
        workflowId === "generate-wiki:platform:repo-99"
          ? { outcome: "published", revisionId: "revision", failure: null, runMs: 60 * MINUTE }
          : { outcome: "published", revisionId: "revision", failure: null, runMs: MINUTE },
      before: async () => {
        await env.client.workflow.start("generateWiki", {
          taskQueue: TASK_QUEUE,
          workflowId: "generate-wiki:platform:repo-99",
        });
      },
      // The run that was going ends on its own, so nothing is left running.
      after: () => env.client.workflow.getHandle("generate-wiki:platform:repo-99").result(),
    });

    expect(generations).toEqual(["generate-wiki:platform:repo-99"]);
    expect(recorded).toEqual([
      {
        item: item(99),
        head: "head-of-repo-99",
        outcome: "running",
        revisionId: null,
        failure: null,
      },
    ]);
  }, 120_000);

  it("passes a failed Generation's revision and failure on, and a busy one's outcome", async () => {
    const items = [1, 2].map(item);

    const { recorded } = await tick({
      items,
      run: (workflowId) =>
        workflowId.endsWith("repo-1")
          ? {
              outcome: "failed",
              revisionId: "revision-1",
              failure: { kind: "system", reason: "validation_failed" },
              runMs: MINUTE,
            }
          : { outcome: "busy", revisionId: null, failure: null, runMs: MINUTE },
    });

    expect(recorded).toEqual(
      expect.arrayContaining([
        {
          item: item(1),
          head: "head-of-repo-1",
          outcome: "failed",
          revisionId: "revision-1",
          failure: { kind: "system", reason: "validation_failed" },
        },
        {
          item: item(2),
          head: "head-of-repo-2",
          outcome: "busy",
          revisionId: null,
          failure: null,
        },
      ]),
    );
  }, 120_000);

  it("starts nothing new after 50 minutes, and waits for what it started", async () => {
    const items = [1, 2, 3, 4].map(item);

    const { result, inspected, recorded } = await tick({
      items,
      concurrency: 1,
      run: () => ({
        outcome: "published",
        revisionId: "revision",
        failure: null,
        runMs: 30 * MINUTE,
      }),
    });

    expect(result).toEqual({ inspected: 2, started: 2, left: 2 });
    expect(inspected).toEqual(["repo-1", "repo-2"]);
    expect(recorded).toHaveLength(2);
  }, 120_000);

  it("puts off an item whose inspection fails, and goes on with the rest", async () => {
    const items = [1, 2].map(item);

    const { result, recorded, putOff } = await tick({
      items,
      decide: (due, n) => (n === 0 ? "throw" : generate(due)),
    });

    expect(result).toEqual({ inspected: 2, started: 1, left: 0 });
    expect(putOff).toEqual(["repo-1"]);
    expect(recorded.map((outcome) => outcome.item.repoId)).toEqual(["repo-2"]);
  }, 120_000);
});
