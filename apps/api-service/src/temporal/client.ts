import {
  WorkflowExecutionAlreadyStartedError,
  WorkflowNotFoundError,
  type Client,
} from "@temporalio/client";
import type { MemberGenerationInput, GenerationRequest } from "../generation/job.js";
import { generationWorkflowId, queuedGenerationWorkflowId, TASK_QUEUE } from "./ids.js";
// Type-only: the API names the workflows by their registered names, so the
// workflow module never loads in the API process.
import type { generateWiki, queuedGeneration } from "./workflows/index.js";

/** How the API starts a Generation. Injected into the HTTP app, faked in tests. */
export interface GenerationStarter {
  /**
   * Starts a Generation of `input.repoId` for `input.orgId`. `started` is false
   * when one is already running for that pair: the caller gets the running
   * one's id, and the request waits in the repository's queue for a fresh run
   * once that one ends.
   */
  start(input: MemberGenerationInput): Promise<{ workflowId: string; started: boolean }>;
}

/**
 * How long a start or a termination may wait for Temporal. The API connects lazily, so while
 * Temporal is down a start would retry for about 20 seconds (gRPC's default
 * backoff, measured against a closed port) with an HTTP request waiting on it.
 */
const START_DEADLINE_MS = 5_000;

/**
 * A backstop for a run that never ends, not a budget. With the default limits
 * the workflow's own timeouts end any run within about 11 hours: up to 3 hours
 * waiting on another run's claim, then every activity timing out on every
 * attempt. More pages (GENERATION_MAX_PAGES) or fewer lanes
 * (GENERATION_PAGE_CONCURRENCY) raise that bound. The backstop must stay above
 * it, because a run it ends records nothing itself: finalizeFailure never
 * runs, so no notification is sent, and the run row stays 'running' until the
 * Organization's next Generation reaches preflight, which closes it as timed
 * out (closeTimedOutRuns in src/generation/runs.ts).
 */
export const GENERATION_EXECUTION_TIMEOUT_MS = 12 * 60 * 60 * 1000;

/**
 * The queue's run timeout, a backstop like GENERATION_EXECUTION_TIMEOUT_MS. A
 * run of the queue starts the fresh Generation once the one it waits for has
 * ended, or continues as new with every request it holds once it has waited 6
 * hours (a start from the API can take the id between two of its tries, so it
 * may wait for more than one Generation), so no run of it reaches this.
 */
const QUEUE_RUN_TIMEOUT_MS = 13 * 60 * 60 * 1000;

/**
 * Starts `generateWiki` under one workflow id per (Organization, Repository).
 *
 * The id is the duplicate guard. Temporal refuses to start an id that is still
 * running (WorkflowExecutionAlreadyStartedError, its default for a running
 * id), so a double-clicked Refresh, or a re-add during a run, never pays for a
 * second Generation at once. The request is not lost either: it goes to the
 * repository's queue (queuedGeneration, through signalWithStart, which starts
 * the queue when none is waiting), which starts one fresh run for every member
 * who asked once the running one has ended. That run resolves the head again,
 * so a push since the running one started is generated. When nothing moved and
 * the earlier run published, it is a free cache hit; when the earlier run
 * failed, it generates again, a Generation the quota counts. Once a run has
 * closed, the default reuse policy (ALLOW_DUPLICATE) lets the same id start
 * again.
 */
export function createGenerationStarter(client: Client): GenerationStarter {
  const withinDeadline = <T>(call: () => Promise<T>) =>
    client.withDeadline(Date.now() + START_DEADLINE_MS, call);
  return {
    async start(input) {
      const workflowId = generationWorkflowId(input.orgId, input.repoId);
      try {
        await withinDeadline(() =>
          client.workflow.start<typeof generateWiki>("generateWiki", {
            taskQueue: TASK_QUEUE,
            workflowId,
            args: [input],
            workflowExecutionTimeout: GENERATION_EXECUTION_TIMEOUT_MS,
          }),
        );
        return { workflowId, started: true };
      } catch (error) {
        if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
      }
      const request: GenerationRequest = { userId: input.userId, trigger: input.trigger };
      await withinDeadline(() =>
        client.workflow.signalWithStart<typeof queuedGeneration, [GenerationRequest]>(
          "queuedGeneration",
          {
            taskQueue: TASK_QUEUE,
            workflowId: queuedGenerationWorkflowId(input.orgId, input.repoId),
            args: [
              {
                orgId: input.orgId,
                repoId: input.repoId,
                generationWorkflowId: workflowId,
                executionTimeoutMs: GENERATION_EXECUTION_TIMEOUT_MS,
              },
            ],
            signal: "generationRequested",
            signalArgs: [request],
            workflowRunTimeout: QUEUE_RUN_TIMEOUT_MS,
          },
        ),
      );
      return { workflowId, started: false };
    },
  };
}

/** How the API stops an Organization's Generations before it deletes the Organization. */
export interface GenerationStopper {
  /**
   * Ends the Organization's Generation of each repository, and the queue of requests waiting
   * for it. One that has already ended is no error. It stops repository by repository, so when
   * it fails, some of the Generations may already have been stopped.
   */
  stop(orgId: string, repoIds: readonly string[]): Promise<void>;
}

/** Why a stopped workflow was ended, as Temporal records it. */
const DELETED_REASON = "Its Organization is being deleted.";

/**
 * Stops Generations by terminating their workflows: a cancel would run the Generation's failure
 * handling, which writes a run's end and a notification to the very Organization being deleted.
 * The queue goes first: once its Generation ends, it would start the fresh run it holds. A
 * workflow that is not running (never started, or already closed) answers WorkflowNotFoundError,
 * which is what stopping it would have achieved. A terminated Generation of a public repository
 * keeps its claim on the revision until the claim's lease ends, so another Organization
 * generating the same commit waits for it meanwhile.
 */
export function createGenerationStopper(client: Client): GenerationStopper {
  const terminate = async (workflowId: string): Promise<void> => {
    try {
      await client.withDeadline(Date.now() + START_DEADLINE_MS, () =>
        client.workflow.getHandle(workflowId).terminate(DELETED_REASON),
      );
    } catch (error) {
      if (!(error instanceof WorkflowNotFoundError)) throw error;
    }
  };
  return {
    async stop(orgId, repoIds) {
      for (const repoId of repoIds) {
        await terminate(queuedGenerationWorkflowId(orgId, repoId));
        await terminate(generationWorkflowId(orgId, repoId));
      }
    },
  };
}
