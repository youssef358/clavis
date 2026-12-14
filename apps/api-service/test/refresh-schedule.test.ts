import { describe, expect, it } from "vitest";
import {
  ScheduleAlreadyRunning,
  type ScheduleDescription,
  type ScheduleHandle,
  type ScheduleOptions,
  type ScheduleUpdateOptions,
} from "@temporalio/client";
import { TASK_QUEUE } from "../src/temporal/ids.js";
import {
  ensureRefreshSchedule,
  REFRESH_SCHEDULE_ID,
  REFRESH_TICK_WORKFLOW_ID,
  type RefreshScheduleClient,
} from "../src/temporal/schedule.js";

interface Stored {
  definition: Pick<ScheduleUpdateOptions, "spec" | "action" | "policies">;
  state: { paused: boolean; note?: string };
}

/**
 * Behaves as Temporal's ScheduleClient does for the calls this module makes:
 * create refuses an id that exists with ScheduleAlreadyRunning, update hands
 * the stored description to its function and stores what it returns, and
 * trigger starts one action with the overlap policy given.
 */
function fakeSchedules() {
  const stored = new Map<string, Stored>();
  const triggers: Array<{ scheduleId: string; overlap: unknown }> = [];
  const client: RefreshScheduleClient = {
    create: (options: ScheduleOptions) => {
      if (stored.has(options.scheduleId)) {
        return Promise.reject(
          new ScheduleAlreadyRunning("Schedule already exists and is running", options.scheduleId),
        );
      }
      const { spec, action, policies, state } = options;
      stored.set(options.scheduleId, {
        definition: { spec, action, policies },
        state: { paused: state?.paused ?? false, ...(state?.note ? { note: state.note } : {}) },
      });
      return Promise.resolve(client.getHandle(options.scheduleId));
    },
    getHandle: (scheduleId: string) =>
      ({
        scheduleId,
        update: (updateFn: (previous: ScheduleDescription) => ScheduleUpdateOptions) => {
          const current = stored.get(scheduleId);
          if (current === undefined) return Promise.reject(new Error("schedule not found"));
          const previous = { ...current.definition, state: current.state };
          const { spec, action, policies, state } = updateFn(
            previous as unknown as ScheduleDescription,
          );
          stored.set(scheduleId, {
            definition: { spec, action, policies },
            state: state as Stored["state"],
          });
          return Promise.resolve();
        },
        trigger: (overlap?: unknown) => {
          if (!stored.has(scheduleId)) return Promise.reject(new Error("schedule not found"));
          triggers.push({ scheduleId, overlap });
          return Promise.resolve();
        },
      }) as unknown as ScheduleHandle,
  };
  return { client, stored, triggers };
}

const DEFINITION = {
  spec: { intervals: [{ every: "1 hour" }] },
  action: {
    type: "startWorkflow",
    workflowType: "dispatchRefresh",
    workflowId: REFRESH_TICK_WORKFLOW_ID,
    taskQueue: TASK_QUEUE,
    args: [],
  },
  policies: { overlap: "SKIP", catchupWindow: "1 minute" },
};

describe("ensureRefreshSchedule", () => {
  it("creates the hourly Schedule, skipping a tick while one runs, and starts one tick", async () => {
    const schedules = fakeSchedules();

    expect(await ensureRefreshSchedule(schedules.client)).toBe("created");

    expect(schedules.stored.get(REFRESH_SCHEDULE_ID)?.definition).toEqual(DEFINITION);
    expect(schedules.triggers).toEqual([{ scheduleId: REFRESH_SCHEDULE_ID, overlap: "SKIP" }]);
  });

  it("brings an existing Schedule to this build's definition at the next start-up", async () => {
    const schedules = fakeSchedules();
    await schedules.client.create({
      scheduleId: REFRESH_SCHEDULE_ID,
      spec: { intervals: [{ every: "1 day" }] },
      action: {
        type: "startWorkflow",
        workflowType: "dispatchRefresh",
        taskQueue: "old-queue",
        args: [],
      },
      policies: { overlap: "ALLOW_ALL", catchupWindow: "1 year" },
    });

    expect(await ensureRefreshSchedule(schedules.client)).toBe("updated");

    expect(schedules.stored.get(REFRESH_SCHEDULE_ID)?.definition).toEqual(DEFINITION);
  });

  it("is the same Schedule however many times the worker starts, one tick each time", async () => {
    const schedules = fakeSchedules();

    await ensureRefreshSchedule(schedules.client);
    await ensureRefreshSchedule(schedules.client);
    await ensureRefreshSchedule(schedules.client);

    expect([...schedules.stored.keys()]).toEqual([REFRESH_SCHEDULE_ID]);
    expect(schedules.stored.get(REFRESH_SCHEDULE_ID)?.definition).toEqual(DEFINITION);
    expect(schedules.triggers).toHaveLength(3);
  });

  it("keeps a pause an operator set", async () => {
    const schedules = fakeSchedules();
    await ensureRefreshSchedule(schedules.client);
    schedules.stored.get(REFRESH_SCHEDULE_ID)!.state = { paused: true, note: "an outage" };

    await ensureRefreshSchedule(schedules.client);

    expect(schedules.stored.get(REFRESH_SCHEDULE_ID)?.state).toEqual({
      paused: true,
      note: "an outage",
    });
  });
});
