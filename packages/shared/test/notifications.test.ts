import { describe, expect, it } from "vitest";
import {
  GENERATION_NOTIFICATION_TYPES,
  NOTIFICATION_TYPES,
  generationNotificationPayload,
  schedulePausedPayload,
} from "../src/index.js";

const published = {
  repoId: "8a1f0c52-5d0e-4a8e-9a4c-2f1f8f7f6b11",
  repoFullName: "acme/widgets",
  revisionId: "0b7c6a8e-1a2b-4c3d-8e9f-0a1b2c3d4e5f",
  outcome: "published",
  failure: null,
};

const failed = {
  repoId: "8a1f0c52-5d0e-4a8e-9a4c-2f1f8f7f6b11",
  repoFullName: "acme/widgets",
  revisionId: null,
  outcome: "failed",
  failure: {
    kind: "user_fixable",
    reason: "quota_exceeded",
    message: "This organization reached its daily generation limit.",
  },
};

/** The paths of the issues a payload raises; empty when it is valid. */
function problems(payload: unknown): string[] {
  const result = generationNotificationPayload.safeParse(payload);
  return result.success ? [] : result.error.issues.map((issue) => issue.path.join("."));
}

describe("notification types", () => {
  it("names the two generation outcomes and a paused automatic refresh", () => {
    expect(NOTIFICATION_TYPES).toEqual([
      "generation.succeeded",
      "generation.failed",
      "refresh.schedule_paused",
    ]);
    expect(GENERATION_NOTIFICATION_TYPES).toEqual(["generation.succeeded", "generation.failed"]);
  });
});

describe("schedulePausedPayload", () => {
  it("takes the repository and a reason, and nothing else", () => {
    const paused = { repoId: "r", repoFullName: "acme/api", reason: "source_unavailable" };
    expect(schedulePausedPayload.parse(paused)).toEqual(paused);
    expect(schedulePausedPayload.safeParse({ ...paused, reason: "" }).success).toBe(false);
    expect(schedulePausedPayload.safeParse({ ...paused, outcome: "failed" }).success).toBe(false);
  });
});

describe("generationNotificationPayload's trigger", () => {
  it("is absent, or names a scheduled run", () => {
    expect(problems({ ...published, trigger: "scheduled" })).toEqual([]);
    expect(problems({ ...published, trigger: "refresh" })).not.toEqual([]);
  });
});

describe("generationNotificationPayload", () => {
  it("accepts a published, a cache-hit and a failed payload", () => {
    expect(generationNotificationPayload.parse(published)).toEqual(published);
    expect(problems({ ...published, outcome: "cache_hit" })).toEqual([]);
    expect(generationNotificationPayload.parse(failed)).toEqual(failed);
  });

  it("accepts a failure that happened after the revision was claimed", () => {
    expect(problems({ ...failed, revisionId: published.revisionId })).toEqual([]);
  });

  it("rejects a failed payload that does not say why", () => {
    expect(problems({ ...failed, failure: null })).toEqual(["failure"]);
  });

  it("rejects a success that carries a failure or names no revision", () => {
    expect(problems({ ...published, failure: failed.failure })).toEqual(["failure"]);
    expect(problems({ ...published, outcome: "cache_hit", revisionId: null })).toEqual([
      "revisionId",
    ]);
  });

  it("rejects unknown keys, unknown outcomes and unknown failure kinds", () => {
    expect(problems({ ...published, token: "ghs_x" })).toEqual([""]);
    expect(problems({ ...published, outcome: "partial" })).toEqual(["outcome"]);
    expect(problems({ ...failed, failure: { ...failed.failure, kind: "transient" } })).toEqual([
      "failure.kind",
    ]);
  });

  it("rejects a failure that carries diagnostics, which stay on the revision row", () => {
    // The worker's FailureInfo has a detail field; a notification takes only
    // its kind, reason and message.
    const withDetail = { ...failed.failure, detail: "connection reset" };
    expect(problems({ ...failed, failure: withDetail })).toEqual(["failure"]);
  });

  it("rejects an empty repository name or failure message", () => {
    expect(problems({ ...published, repoFullName: "" })).toEqual(["repoFullName"]);
    expect(problems({ ...failed, failure: { ...failed.failure, message: "" } })).toEqual([
      "failure.message",
    ]);
  });
});
