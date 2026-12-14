import {
  continueAsNew,
  defineSignal,
  ParentClosePolicy,
  setHandler,
  sleep,
  startChild,
  TemporalFailure,
  workflowInfo,
} from "@temporalio/workflow";
// Type-only, as everything internal in workflow code: the bundler erases it.
import type {
  MemberGenerationInput,
  GenerationQueue,
  GenerationRequest,
} from "../../generation/job.js";

/**
 * A member asked for a Generation of the queue's repository while one was running: the API
 * sends it with signalWithStart, which starts the queue when none is waiting.
 */
export const generationRequested = defineSignal<[GenerationRequest]>("generationRequested");

/**
 * startChild refused the workflow id because a run under it is still going: Temporal's
 * WorkflowExecutionAlreadyStartedError, which @temporalio/workflow does not export.
 */
function isAlreadyStarted(error: unknown): boolean {
  return error instanceof TemporalFailure && error.name === "WorkflowExecutionAlreadyStartedError";
}

/** The first pause before the queue asks again whether the running Generation has ended. */
const FIRST_WAIT_MS = 15_000;
/** The pause doubles up to this: a Generation runs for minutes, at worst for hours. */
const LONGEST_WAIT_MS = 5 * 60_000;
/**
 * How long one run of the queue waits before it continues as new with its requests. The API
 * gives each run 13 hours, and the run that is waited for can be another than the first: a start
 * from the API can take the id in a pause between two tries. A run that waited this long hands
 * its requests to a fresh run instead of risking that timeout, which would drop them unannounced.
 */
const LONGEST_RUN_WAIT_MS = 6 * 60 * 60_000;

/**
 * The input of the fresh Generation: the first request's member and trigger, and every other
 * member who asked, once each, to be told as that member is.
 */
function freshRun(
  queue: GenerationQueue,
  batch: GenerationRequest[],
): MemberGenerationInput | null {
  const [first] = batch;
  if (first === undefined) return null;
  const others = [...new Set(batch.map((request) => request.userId))].filter(
    (userId) => userId !== first.userId,
  );
  return {
    orgId: queue.orgId,
    repoId: queue.repoId,
    trigger: first.trigger,
    userId: first.userId,
    ...(others.length > 0 ? { requestedBy: others } : {}),
  };
}

/**
 * Adds a request to those waiting for the same fresh run, unless its member already waits there:
 * that run resolves the head when it starts, so a second ask of theirs adds nothing, and the first
 * one's trigger stays. This keeps the list, and the queue's input when it continues as new, to one
 * request per member.
 */
function addWaiting(waiting: GenerationRequest[], request: GenerationRequest): void {
  if (!waiting.some((other) => other.userId === request.userId)) waiting.push(request);
}

/**
 * Whether this run of the queue has waited long enough to continue as new: Temporal suggests it
 * once the history grows large, and LONGEST_RUN_WAIT_MS bounds the time. Date.now() is the
 * workflow's clock, replayed from history.
 */
function waitedLong(): boolean {
  const info = workflowInfo();
  return (
    info.continueAsNewSuggested || Date.now() - info.runStartTime.getTime() > LONGEST_RUN_WAIT_MS
  );
}

/**
 * Holds the requests for a Generation of one repository that came while a run of it was going,
 * and starts one fresh run for all of them once that run has ended, so a Refresh after a new push
 * generates the new head. The fresh run's preflight resolves the head again: when nothing moved
 * and the run waited for published, it is a free cache hit, never counted by the quota; when that
 * run failed, the fresh run generates again, a Generation of its own that the quota counts.
 *
 * The API starts or signals it under one workflow id per (Organization, Repository)
 * (signalWithStart); generateWiki never sees it, so its commands are unchanged. Temporal refuses
 * a second execution under a workflow id that is still running, so the queue starts the fresh run
 * as a child under generateWiki's own id, abandoned to run on its own, and while that id is taken
 * it waits, longer each time, and asks again. Each attempt takes every request that has come so
 * far, one per member. Requests that come once the fresh run has started wait for that one in
 * turn: the queue continues as new with them, as it does with every request it holds once it has
 * waited long (waitedLong).
 */
export async function queuedGeneration(
  queue: GenerationQueue,
  carried: GenerationRequest[] = [],
): Promise<void> {
  const pending: GenerationRequest[] = [];
  for (const request of carried) addWaiting(pending, request);
  setHandler(generationRequested, (request) => {
    addWaiting(pending, request);
  });

  let wait = FIRST_WAIT_MS;
  for (;;) {
    const batch = pending.splice(0);
    const input = freshRun(queue, batch);
    if (input === null) return;
    try {
      await startChild("generateWiki", {
        workflowId: queue.generationWorkflowId,
        args: [input],
        parentClosePolicy: ParentClosePolicy.ABANDON,
        workflowExecutionTimeout: queue.executionTimeoutMs,
      });
      break;
    } catch (error) {
      if (!isAlreadyStarted(error)) throw error;
      // The batch waits again, ahead of what came during the attempt, one request per member.
      const during = pending.splice(0);
      pending.push(...batch);
      for (const request of during) addWaiting(pending, request);
      if (waitedLong()) await continueAsNew<typeof queuedGeneration>(queue, pending);
      await sleep(wait);
      wait = Math.min(wait * 2, LONGEST_WAIT_MS);
    }
  }
  if (pending.length > 0) await continueAsNew<typeof queuedGeneration>(queue, pending);
}
