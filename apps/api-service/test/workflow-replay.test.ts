import { fileURLToPath } from "node:url";
import { Worker } from "@temporalio/worker";
import { describe, expect, it } from "vitest";
import { historyText, loadHistories, secretsIn } from "./helpers/histories.js";

/** The workflows directory, exactly as the worker loads it (src/temporal/worker.ts). */
const WORKFLOWS_PATH = fileURLToPath(new URL("../src/temporal/workflows", import.meta.url));

/**
 * Every history the guard replays, by file name, with its workflow type.
 * A run can be in flight for up to 12 hours and replays against whatever code
 * the worker runs by then, so a change to a workflow's sequence of commands
 * must go behind `patched()`. A change that does that captures new histories
 * and adds their names here; it never deletes one, because runs recorded by
 * the old code can still be in flight when the new code deploys.
 */
const RECORDED: Array<[name: string, workflowType: string]> = [
  ["plan5-busy-then-published", "generateWiki"],
  ["plan5-cache-hit", "generateWiki"],
  ["plan5-dropped-topic", "generateWiki"],
  ["plan5-failed-platform-key", "generateWiki"],
  ["plan5-published", "generateWiki"],
  ["plan8-queued-generation", "queuedGeneration"],
];
const NAMES = RECORDED.map(([name]) => name);

describe("workflow replay guard", () => {
  // Offline: replay needs no Temporal server, no database and no activities.
  // Each recorded activity result is fed back to the workflow code, which must
  // issue the same commands, in the same order, that it issued when recorded.
  const histories = loadHistories();

  it("keeps every recorded history", () => {
    expect(histories.map((recorded) => recorded.workflowId)).toEqual(NAMES);
  });

  it("holds whole executions of the workflow each names, from start to completion", () => {
    // A truncated history, or another workflow's, would replay without
    // exercising the commands it was recorded for.
    const shapes = histories.map(({ workflowId, history }) => {
      const { events } = history as {
        events: Array<{
          eventType: string;
          workflowExecutionStartedEventAttributes?: { workflowType?: { name?: string } };
        }>;
      };
      return {
        workflowId,
        workflowType: events[0]?.workflowExecutionStartedEventAttributes?.workflowType?.name,
        first: events[0]?.eventType,
        last: events.at(-1)?.eventType,
      };
    });
    expect(shapes).toEqual(
      RECORDED.map(([workflowId, workflowType]) => ({
        workflowId,
        workflowType,
        first: "EVENT_TYPE_WORKFLOW_EXECUTION_STARTED",
        last: "EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED",
      })),
    );
  });

  it("replays every recorded history against the current workflow code", async () => {
    const results: Array<{ workflowId: string; error: string | null }> = [];
    for await (const result of Worker.runReplayHistories(
      { workflowsPath: WORKFLOWS_PATH, replayName: "generate-wiki-replay" },
      histories,
    )) {
      results.push({
        workflowId: result.workflowId,
        error: result.error === undefined ? null : `${result.error.name}: ${result.error.message}`,
      });
    }
    expect(results).toEqual(NAMES.map((workflowId) => ({ workflowId, error: null })));
  }, 120_000);

  it("holds no key and no token", () => {
    const found = histories.map(({ workflowId, history }) => ({
      workflowId,
      secrets: secretsIn(historyText(history)),
    }));
    expect(found).toEqual(NAMES.map((workflowId) => ({ workflowId, secrets: [] })));
  });

  it("finds a key or a token hidden in an encoded payload", () => {
    // The check above passes vacuously if payloads are never decoded.
    const payload = (value: unknown) => ({
      metadata: { encoding: Buffer.from("json/plain").toString("base64") },
      data: Buffer.from(JSON.stringify(value)).toString("base64"),
    });
    const leaky = {
      events: [
        {
          activityTaskScheduledEventAttributes: {
            input: {
              payloads: [payload({ apiKey: process.env.PLATFORM_LLM_API_KEY, token: "ghs_1" })],
            },
          },
        },
      ],
    };
    expect(secretsIn(historyText(leaky))).toEqual([
      "a GitHub installation token (ghs_)",
      "PLATFORM_LLM_API_KEY",
    ]);
  });
});
