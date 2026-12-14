import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  Client,
  Connection,
  defaultPayloadConverter,
  ServiceError,
  WorkflowNotFoundError,
} from "@temporalio/client";
import { TestWorkflowEnvironment } from "@temporalio/testing";
import type { MemberGenerationInput } from "../src/generation/job.js";
import { createGenerationStarter, createGenerationStopper } from "../src/temporal/client.js";

// No worker polls the queue in this file, so a started run stays Running:
// exactly the state a second start has to collide with. Time only skips while
// a test awaits a workflow's result, which none of these do.
let env: TestWorkflowEnvironment;

beforeAll(async () => {
  env = await TestWorkflowEnvironment.createTimeSkipping();
}, 120_000);

afterAll(async () => {
  await env?.teardown();
}, 120_000);

function input(repoId: string): MemberGenerationInput {
  return { orgId: "org_starter", repoId, trigger: "add", userId: "user_starter" };
}

describe("createGenerationStarter", () => {
  it("starts generateWiki on the clavis queue under the (org, repo) id", async () => {
    const starter = createGenerationStarter(env.client);

    expect(await starter.start(input("repo-1"))).toEqual({
      workflowId: "generate-wiki:org_starter:repo-1",
      started: true,
    });

    const handle = env.client.workflow.getHandle("generate-wiki:org_starter:repo-1");
    const description = await handle.describe();
    expect(description.type).toBe("generateWiki");
    expect(description.taskQueue).toBe("clavis");
    expect(description.status.name).toBe("RUNNING");
    const timeout = description.raw.executionConfig?.workflowExecutionTimeout;
    expect(Number(timeout?.seconds)).toBe(12 * 60 * 60);

    // The workflow receives exactly the input it was started with.
    const history = await handle.fetchHistory();
    const payload =
      history.events?.[0]?.workflowExecutionStartedEventAttributes?.input?.payloads?.[0];
    expect(payload).toBeDefined();
    expect(defaultPayloadConverter.fromPayload(payload!)).toEqual(input("repo-1"));
  });

  it("queues a request that finds a generation running instead of starting a second one", async () => {
    const starter = createGenerationStarter(env.client);
    await starter.start(input("repo-2"));
    const handle = env.client.workflow.getHandle("generate-wiki:org_starter:repo-2");
    const { runId } = await handle.describe();

    expect(
      await starter.start({ ...input("repo-2"), trigger: "refresh", userId: "user_other" }),
    ).toEqual({ workflowId: "generate-wiki:org_starter:repo-2", started: false });
    // Still the first run: nothing was terminated or replaced.
    expect((await handle.describe()).runId).toBe(runId);

    // The request waits in the repository's queue, which starts a fresh run once this one ends.
    const queue = env.client.workflow.getHandle("generate-wiki-queue:org_starter:repo-2");
    const described = await queue.describe();
    expect(described.type).toBe("queuedGeneration");
    expect(described.taskQueue).toBe("clavis");
    expect(described.status.name).toBe("RUNNING");
    const events = (await queue.fetchHistory()).events ?? [];
    const started = events[0]?.workflowExecutionStartedEventAttributes?.input?.payloads?.[0];
    expect(defaultPayloadConverter.fromPayload(started!)).toEqual({
      orgId: "org_starter",
      repoId: "repo-2",
      generationWorkflowId: "generate-wiki:org_starter:repo-2",
      executionTimeoutMs: 12 * 60 * 60 * 1000,
    });
    const signalled = events.find((event) => event.workflowExecutionSignaledEventAttributes);
    const attributes = signalled?.workflowExecutionSignaledEventAttributes;
    expect(attributes?.signalName).toBe("generationRequested");
    expect(defaultPayloadConverter.fromPayload(attributes!.input!.payloads![0]!)).toEqual({
      userId: "user_other",
      trigger: "refresh",
    });
  });

  it("fails, not as queued, when a request that finds a run going cannot reach the queue", async () => {
    await createGenerationStarter(env.client).start(input("repo-6"));
    // The second start is refused by the server (a run is going); the signal then fails as the
    // SDK reports any failed call, with a ServiceError.
    const signalFails = {
      withDeadline: env.client.withDeadline.bind(env.client),
      workflow: {
        start: env.client.workflow.start.bind(env.client.workflow),
        signalWithStart: () =>
          Promise.reject(new ServiceError("Failed to signalWithStart Workflow")),
      },
    } as unknown as Client;

    // A start that rejects is what the routes answer 503 generation_unavailable for.
    await expect(
      createGenerationStarter(signalFails).start({ ...input("repo-6"), trigger: "refresh" }),
    ).rejects.toThrow("Failed to signalWithStart Workflow");
    await expect(
      env.client.workflow.getHandle("generate-wiki-queue:org_starter:repo-6").describe(),
    ).rejects.toBeInstanceOf(WorkflowNotFoundError);
  });

  it("starts again once the previous run has closed", async () => {
    const starter = createGenerationStarter(env.client);
    await starter.start(input("repo-3"));
    const first = env.client.workflow.getHandle("generate-wiki:org_starter:repo-3");
    const { runId: firstRunId } = await first.describe();
    await first.terminate("closed by the test");

    expect(await starter.start(input("repo-3"))).toEqual({
      workflowId: "generate-wiki:org_starter:repo-3",
      started: true,
    });
    const latest = await env.client.workflow
      .getHandle("generate-wiki:org_starter:repo-3")
      .describe();
    expect(latest.runId).not.toBe(firstRunId);
    expect(latest.status.name).toBe("RUNNING");
  });

  it("works over a lazy connection, as server.ts builds it", async () => {
    const connection = Connection.lazy({ address: env.address });
    try {
      const starter = createGenerationStarter(new Client({ connection }));
      expect(await starter.start(input("repo-4"))).toEqual({
        workflowId: "generate-wiki:org_starter:repo-4",
        started: true,
      });
    } finally {
      await connection.close();
    }
  });

  it("fails within its deadline, not as 'already running', when Temporal is unreachable", async () => {
    // Nothing listens on port 1. A lazy connection only finds out on the first
    // call; without the deadline, gRPC retries it for about 20 seconds.
    const connection = Connection.lazy({ address: "127.0.0.1:1" });
    try {
      const starter = createGenerationStarter(new Client({ connection }));
      const startedAt = Date.now();
      await expect(starter.start(input("repo-5"))).rejects.toThrow("Failed to start Workflow");
      expect(Date.now() - startedAt).toBeLessThan(15_000);
    } finally {
      await connection.close();
    }
  }, 30_000);
});

describe("createGenerationStopper", () => {
  it("terminates a repository's Generation and the queue waiting for it", async () => {
    const starter = createGenerationStarter(env.client);
    await starter.start(input("repo-stop"));
    await starter.start({ ...input("repo-stop"), trigger: "refresh" });
    const generation = env.client.workflow.getHandle("generate-wiki:org_starter:repo-stop");
    const queue = env.client.workflow.getHandle("generate-wiki-queue:org_starter:repo-stop");

    await createGenerationStopper(env.client).stop("org_starter", ["repo-stop"]);

    expect((await generation.describe()).status.name).toBe("TERMINATED");
    expect((await queue.describe()).status.name).toBe("TERMINATED");
  });

  it("is no error for a repository with nothing ever started", async () => {
    await createGenerationStopper(env.client).stop("org_starter", ["repo-never-started"]);
  });

  it("is no error for a Generation that has already been terminated", async () => {
    await createGenerationStarter(env.client).start(input("repo-closed"));
    const stopper = createGenerationStopper(env.client);
    await stopper.stop("org_starter", ["repo-closed"]);
    await stopper.stop("org_starter", ["repo-closed"]);
    const handle = env.client.workflow.getHandle("generate-wiki:org_starter:repo-closed");
    expect((await handle.describe()).status.name).toBe("TERMINATED");
  });
});
