import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type {
  GenerationNotificationPayload,
  GenerationNotificationType,
  SchedulePausedPayload,
} from "@clavis/shared";
import { withOrgContext, type Db } from "../src/db/client.js";
import { notifications } from "../src/db/schema.js";
import type { FailureInfo } from "../src/generation/job.js";
import { notify } from "../src/notifications/notify.js";
import { resetTestDb, seedOrganizations, setupTestDb } from "./helpers/test-db.js";

const ORG_A = "org_notify_a";
const ORG_B = "org_notify_b";
const USER = "user_notify";

const published: GenerationNotificationPayload = {
  repoId: "8a1f0c52-5d0e-4a8e-9a4c-2f1f8f7f6b11",
  repoFullName: "acme/widgets",
  revisionId: "0b7c6a8e-1a2b-4c3d-8e9f-0a1b2c3d4e5f",
  outcome: "published",
  failure: null,
};

const failed: GenerationNotificationPayload = {
  repoId: "8a1f0c52-5d0e-4a8e-9a4c-2f1f8f7f6b11",
  repoFullName: "acme/widgets",
  revisionId: null,
  outcome: "failed",
  failure: {
    kind: "user_fixable",
    reason: "llm_invalid_key",
    message: "OpenRouter rejected this organization's API key. Update it in the settings.",
  },
};

let db: Db;
let close: () => Promise<void>;

/** The notifications visible from an org context (null = platform). */
function visibleTo(orgId: string | null) {
  return withOrgContext(db, orgId, (tx) => tx.select().from(notifications));
}

/**
 * Runs the attempt, which must reject with `error`, and checks it wrote no row.
 * A thunk, so the "before" count is taken before the attempt starts.
 */
async function expectNothingWritten(
  attempt: () => Promise<void>,
  error: string | RegExp,
): Promise<void> {
  const before = (await visibleTo(ORG_A)).length;
  await expect(attempt()).rejects.toThrow(error);
  expect(await visibleTo(ORG_A)).toHaveLength(before);
}

beforeAll(async () => {
  ({ db, close } = setupTestDb());
  await resetTestDb();
  // notifications.org_id references organization.id; user_id has no FK.
  await seedOrganizations([ORG_A, ORG_B]);
});

afterAll(async () => {
  await close();
});

describe("notify", () => {
  it("inserts a notification that only its own organization can read", async () => {
    await notify(db, {
      orgId: ORG_A,
      userId: USER,
      type: "generation.succeeded",
      payload: published,
    });

    const rows = await visibleTo(ORG_A);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      orgId: ORG_A,
      userId: USER,
      type: "generation.succeeded",
      payload: published,
      readAt: null,
    });
    expect(await visibleTo(ORG_B)).toHaveLength(0);
    expect(await visibleTo(null)).toHaveLength(0);
  });

  it("records a failure with its reason and message", async () => {
    await notify(db, { orgId: ORG_B, userId: USER, type: "generation.failed", payload: failed });

    const rows = await visibleTo(ORG_B);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ type: "generation.failed", payload: failed });
  });

  it("rejects an invalid payload before it reaches the database", async () => {
    await expectNothingWritten(
      () =>
        notify(db, {
          orgId: ORG_A,
          userId: USER,
          type: "generation.failed",
          payload: { ...failed, failure: null },
        }),
      /a failed generation must say why it failed/,
    );
    await expectNothingWritten(
      () =>
        notify(db, {
          orgId: ORG_A,
          userId: USER,
          type: "generation.succeeded",
          payload: { ...published, revisionId: null },
        }),
      /a published generation must name its revision/,
    );
  });

  it("rejects a type that contradicts the outcome", async () => {
    await expectNothingWritten(
      () =>
        notify(db, { orgId: ORG_A, userId: USER, type: "generation.succeeded", payload: failed }),
      'a generation.succeeded notification cannot report the outcome "failed"',
    );
    await expectNothingWritten(
      () =>
        notify(db, { orgId: ORG_A, userId: USER, type: "generation.failed", payload: published }),
      'a generation.failed notification cannot report the outcome "published"',
    );
  });

  it("records a paused schedule with its repository and reason, and refuses any other key", async () => {
    const paused: SchedulePausedPayload = {
      repoId: "repo-1",
      repoFullName: "acme/api",
      reason: "source_unavailable",
    };
    await notify(db, {
      orgId: ORG_B,
      userId: USER,
      type: "refresh.schedule_paused",
      payload: paused,
    });

    expect(await visibleTo(ORG_B)).toContainEqual(
      expect.objectContaining({ type: "refresh.schedule_paused", payload: paused }),
    );
    await expectNothingWritten(
      () =>
        notify(db, {
          orgId: ORG_A,
          userId: USER,
          type: "refresh.schedule_paused",
          payload: { ...paused, outcome: "failed" } as SchedulePausedPayload,
        }),
      /outcome/,
    );
  });

  it("records the scheduled trigger of a run a private schedule started", async () => {
    await notify(db, {
      orgId: ORG_A,
      userId: USER,
      type: "generation.succeeded",
      payload: { ...published, trigger: "scheduled" },
    });

    expect(await visibleTo(ORG_A)).toContainEqual(
      expect.objectContaining({ payload: { ...published, trigger: "scheduled" } }),
    );
  });

  it("rejects a notification type the product does not define", async () => {
    // What an untyped caller could send; the type system alone cannot stop it.
    const undefinedType: string = "generation.started";
    await expectNothingWritten(
      () =>
        notify(db, {
          orgId: ORG_A,
          userId: USER,
          type: undefinedType as GenerationNotificationType,
          payload: published,
        }),
      /generation\.succeeded/,
    );
  });

  it("takes a failure's kind, reason and message, never its diagnostics", async () => {
    // A FailureInfo as the workflow records it. Its detail belongs on the
    // revision row; the type system lets the whole object through, so the
    // schema has to stop it.
    const failure: FailureInfo = {
      kind: "system",
      reason: "system_error",
      message: "Generation failed during publish.",
      detail: "connect ECONNREFUSED 127.0.0.1:5432",
    };
    await expectNothingWritten(
      () =>
        notify(db, {
          orgId: ORG_A,
          userId: USER,
          type: "generation.failed",
          payload: { ...failed, failure },
        }),
      /"keys": \[\s+"detail"\s+\]/,
    );

    const { kind, reason, message } = failure;
    const payload = { ...failed, failure: { kind, reason, message } };
    await notify(db, { orgId: ORG_A, userId: USER, type: "generation.failed", payload });
    const rows = await visibleTo(ORG_A);
    expect(rows.map((row) => row.payload)).toContainEqual(payload);
  });
});
