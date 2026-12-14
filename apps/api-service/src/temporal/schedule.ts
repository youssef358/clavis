import {
  ScheduleAlreadyRunning,
  ScheduleOverlapPolicy,
  type ScheduleClient,
  type ScheduleOptions,
  type ScheduleOptionsStartWorkflowAction,
} from "@temporalio/client";
import { TASK_QUEUE } from "./ids.js";
// Type-only: the Schedule names the workflow by its registered name.
import type { dispatchRefresh } from "./workflows/index.js";

/** The Temporal Schedule that starts the scheduled refresh's tick every hour. */
export const REFRESH_SCHEDULE_ID = "scheduled-refresh";

/** The id each tick's workflow runs under; SKIP keeps it to one at a time. */
export const REFRESH_TICK_WORKFLOW_ID = "dispatch-refresh";

/** The part of Temporal's ScheduleClient this module uses; tests fake it. */
export type RefreshScheduleClient = Pick<ScheduleClient, "create" | "getHandle">;

type RefreshScheduleOptions = ScheduleOptions<
  ScheduleOptionsStartWorkflowAction<typeof dispatchRefresh>
>;

/**
 * Every hour; a tick still running when the next is due makes that one skip;
 * a tick missed while Temporal was down is caught up only within a minute, so
 * a long outage ends in one tick, not a burst of them.
 */
function refreshSchedule(): Omit<RefreshScheduleOptions, "scheduleId"> {
  return {
    spec: { intervals: [{ every: "1 hour" }] },
    action: {
      type: "startWorkflow",
      workflowType: "dispatchRefresh",
      workflowId: REFRESH_TICK_WORKFLOW_ID,
      taskQueue: TASK_QUEUE,
      args: [],
    },
    policies: { overlap: ScheduleOverlapPolicy.SKIP, catchupWindow: "1 minute" },
  };
}

/**
 * Creates the Schedule, or brings an existing one to this build's definition,
 * then starts one tick now (skipped when one is running), so a worker that has
 * just started does not wait up to an hour. Run at every worker start-up.
 */
export async function ensureRefreshSchedule(
  schedules: RefreshScheduleClient,
): Promise<"created" | "updated"> {
  const wanted = refreshSchedule();
  let result: "created" | "updated" = "created";
  try {
    await schedules.create({ scheduleId: REFRESH_SCHEDULE_ID, ...wanted });
  } catch (error) {
    if (!(error instanceof ScheduleAlreadyRunning)) throw error;
    await schedules
      .getHandle(REFRESH_SCHEDULE_ID)
      // The state is kept, so a pause an operator set survives a deploy.
      .update((previous) => ({ ...wanted, state: previous.state }));
    result = "updated";
  }
  await schedules.getHandle(REFRESH_SCHEDULE_ID).trigger(ScheduleOverlapPolicy.SKIP);
  return result;
}
