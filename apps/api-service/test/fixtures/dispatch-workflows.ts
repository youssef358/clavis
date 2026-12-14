import { proxyActivities, sleep, workflowInfo } from "@temporalio/workflow";
import type { GenerateWikiResult } from "../../src/generation/job.js";

// The workflows dispatch-refresh.test.ts runs: the real dispatcher, and a stand-in
// generateWiki whose outcome and length the test's activities decide.
export { dispatchRefresh } from "../../src/temporal/workflows/dispatch-refresh.js";

/** How a stand-in Generation goes: its outcome, and how long it runs in workflow time. */
export interface StandInRun {
  outcome: GenerateWikiResult["outcome"];
  revisionId: string | null;
  failure: { kind: "user_fixable" | "system"; reason: string } | null;
  runMs: number;
}

/** The test's activities, called by the stand-in at its start and at its end. */
export interface StandInActivities {
  generationStarted(workflowId: string): Promise<StandInRun>;
  generationEnded(workflowId: string): Promise<void>;
}

const { generationStarted, generationEnded } = proxyActivities<StandInActivities>({
  startToCloseTimeout: "1 minute",
});

/** Stands in for generateWiki under its registered name. */
export async function generateWiki(): Promise<GenerateWikiResult> {
  const { workflowId } = workflowInfo();
  const run = await generationStarted(workflowId);
  await sleep(run.runMs);
  await generationEnded(workflowId);
  return {
    outcome: run.outcome,
    revisionId: run.revisionId,
    failure: run.failure === null ? null : { ...run.failure, message: "stand-in", detail: null },
  };
}
