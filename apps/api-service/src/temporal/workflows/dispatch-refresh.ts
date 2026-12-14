import {
  executeChild,
  log,
  ParentClosePolicy,
  proxyActivities,
  TemporalFailure,
} from "@temporalio/workflow";
// Type-only, as everything internal in workflow code: the bundler erases it.
import type { GenerateWikiResult } from "../../generation/job.js";
import type { DispatchActivities, DispatchItem, DispatchOutcome } from "../dispatch-activities.js";

/** Past this much of a tick, no new item is looked at: the next tick takes the rest. */
const STOP_STARTING_MS = 50 * 60_000;

const RETRY = {
  maximumAttempts: 3,
  initialInterval: "10 seconds",
  backoffCoefficient: 2,
} as const;

const { listDueItems, inspectDueItem, deferDueItem, recordDispatchOutcome } =
  proxyActivities<DispatchActivities>({
    startToCloseTimeout: "5 minutes",
    retry: RETRY,
  });
// Many anonymous `git ls-remote` reads, a few at a time.
const { sweepVisibility } = proxyActivities<DispatchActivities>({
  startToCloseTimeout: "20 minutes",
  retry: RETRY,
});

/** What a tick did, for its history. */
export interface DispatchRefreshResult {
  inspected: number;
  started: number;
  /** Items left for the next tick: past the 50 minutes, or an inspection that failed. */
  left: number;
}

function isAlreadyStarted(error: unknown): boolean {
  return error instanceof TemporalFailure && error.name === "WorkflowExecutionAlreadyStartedError";
}

/**
 * Runs one Generation for a due item under the repository's usual id, abandoned
 * if this tick ends first, then records how it ended. A run already going
 * under that id refuses it: the item is put off and looked at again.
 */
async function generate(
  item: DispatchItem,
  decision: { head: string; workflowId: string; input: unknown; executionTimeoutMs: number },
): Promise<void> {
  let outcome: DispatchOutcome["outcome"];
  let revisionId: string | null = null;
  let failure: DispatchOutcome["failure"] = null;
  try {
    const result = await executeChild<(input: unknown) => Promise<GenerateWikiResult>>(
      "generateWiki",
      {
        workflowId: decision.workflowId,
        args: [decision.input],
        parentClosePolicy: ParentClosePolicy.ABANDON,
        workflowExecutionTimeout: decision.executionTimeoutMs,
      },
    );
    outcome = result.outcome;
    revisionId = result.revisionId;
    failure =
      result.failure === null ? null : { kind: result.failure.kind, reason: result.failure.reason };
  } catch (error) {
    if (isAlreadyStarted(error)) {
      outcome = "running";
    } else {
      // Ended without a result (timed out, terminated): its spend is not known, so its head
      // is not tried again until it moves.
      log.warn("a scheduled Generation ended without a result", { item, error });
      outcome = "failed";
    }
  }
  await recordDispatchOutcome({ item, head: decision.head, outcome, revisionId, failure });
}

/**
 * One tick of the scheduled refresh, started every hour by the Schedule
 * `scheduled-refresh`. It sweeps the visibility of public wikis, then takes the
 * due items most overdue first: each is looked at in turn, and those whose head
 * moved get a Generation, at most `concurrency` at once. The tick waits for
 * them, and starts nothing new after 50 minutes. Every read and write is an
 * activity, so this only sequences; an item whose inspection fails is put off.
 */
export async function dispatchRefresh(): Promise<DispatchRefreshResult> {
  const startedAt = Date.now();
  try {
    await sweepVisibility();
  } catch (error) {
    log.warn("the visibility sweep failed; due items are dispatched anyway", { error });
  }

  const { items, concurrency } = await listDueItems();
  const running = new Set<Promise<void>>();
  let inspected = 0;
  let started = 0;
  for (const item of items) {
    while (running.size >= concurrency) await Promise.race(running);
    if (Date.now() - startedAt >= STOP_STARTING_MS) break;
    inspected += 1;
    let decision;
    try {
      decision = await inspectDueItem(item);
    } catch (error) {
      log.warn("a due item could not be inspected; it is put off", { item, error });
      try {
        await deferDueItem(item);
      } catch (deferError) {
        log.warn("a due item could not be put off; it stays due", { item, error: deferError });
      }
      continue;
    }
    if (decision.action !== "generate") continue;
    started += 1;
    const run: Promise<void> = generate(item, decision)
      .catch((error: unknown) => {
        log.warn("a scheduled Generation's outcome could not be recorded", { item, error });
      })
      .finally(() => running.delete(run));
    running.add(run);
  }
  await Promise.all(running);
  return { inspected, started, left: items.length - inspected };
}
