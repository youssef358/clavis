import {
  notificationView,
  type GenerationNotificationView,
  type NotificationView,
} from "@clavis/shared";
import { describe, expect, it } from "vitest";
import { llmConfigPath } from "@/lib/llm-config";
import {
  BELL_LIST_LIMIT,
  bellListPath,
  markAllReadPath,
  markReadPath,
  notificationHref,
  notificationText,
  unreadBadge,
} from "@/lib/notifications";
import { formatUtc } from "@/lib/utc-time";

const REPO_ID = "6f1c2a4e-1d1b-4c55-9a0e-6a7f1f0f3b21";

/** A notification as the inbox sends it, checked against the shared contract. */
function notification(
  payload: Partial<GenerationNotificationView["payload"]> &
    Pick<GenerationNotificationView["payload"], "outcome">,
): NotificationView {
  const failed = payload.outcome === "failed";
  return notificationView.parse({
    id: "2b0f6a52-55d5-4a8f-8f50-0c9f5a1e7d10",
    type: failed ? "generation.failed" : "generation.succeeded",
    payload: {
      repoId: REPO_ID,
      repoFullName: "acme/api",
      revisionId: failed ? null : "rev-1",
      failure: null,
      ...payload,
    },
    readAt: null,
    createdAt: "2026-11-08T10:15:30.000Z",
  });
}

describe("notificationText", () => {
  it("says a new wiki was published", () => {
    expect(notificationText(notification({ outcome: "published" }))).toBe(
      "The wiki of acme/api was published.",
    );
  });

  it("says a Refresh found the wiki already up to date (a cache hit)", () => {
    expect(notificationText(notification({ outcome: "cache_hit" }))).toBe(
      "The wiki of acme/api is already up to date.",
    );
  });

  it("says a Generation failed, with the worker's sentence for the member", () => {
    const failed = notification({
      outcome: "failed",
      failure: {
        kind: "user_fixable",
        reason: "llm_invalid_key",
        message: "OpenRouter rejected the API key: it is missing, invalid, expired or revoked.",
      },
    });
    expect(notificationText(failed)).toBe(
      "The wiki of acme/api could not be generated. OpenRouter rejected the API key: it is " +
        "missing, invalid, expired or revoked.",
    );
  });
});

describe("notificationText for the automatic refresh", () => {
  it("names a run a private schedule started as a scheduled refresh", () => {
    expect(notificationText(notification({ outcome: "published", trigger: "scheduled" }))).toBe(
      "Scheduled refresh: the wiki of acme/api was published.",
    );
    expect(notificationText(notification({ outcome: "cache_hit", trigger: "scheduled" }))).toBe(
      "Scheduled refresh: the wiki of acme/api is already up to date.",
    );
    const failed = notification({
      outcome: "failed",
      trigger: "scheduled",
      failure: { kind: "system", reason: "busy_timeout", message: "It timed out." },
    });
    expect(notificationText(failed)).toBe(
      "Scheduled refresh: the wiki of acme/api could not be generated. It timed out.",
    );
  });

  it("says why a private schedule paused, and that an admin can resume it", () => {
    const paused = (reason: string) =>
      notificationView.parse({
        id: "5d1c0a52-55d5-4a8f-8f50-0c9f5a1e7d10",
        type: "refresh.schedule_paused",
        payload: { repoId: REPO_ID, repoFullName: "acme/api", reason },
        readAt: null,
        createdAt: "2026-11-08T10:15:30.000Z",
      });
    expect(notificationText(paused("source_unavailable"))).toBe(
      "Automatic refresh of acme/api is paused: Clavis can no longer read the repository. " +
        "An admin can resume it on the repository's page.",
    );
    expect(notificationText(paused("repo_too_large"))).toBe(
      "Automatic refresh of acme/api is paused: the repository is now too large to document. " +
        "An admin can resume it on the repository's page.",
    );
    expect(notificationText(paused("repo_replaced"))).toBe(
      "Automatic refresh of acme/api is paused: its name now belongs to another repository. " +
        "An admin can resume it on the repository's page.",
    );
    expect(notificationText(paused("something_new"))).toBe(
      "Automatic refresh of acme/api is paused. An admin can resume it on the repository's page.",
    );
    expect(notificationHref(paused("repo_replaced"))).toBe("/repos/acme/api");
  });
});

describe("paths", () => {
  it("links a notification to its repository's page in the Workspace, by its name", () => {
    expect(notificationHref(notification({ outcome: "published" }))).toBe("/repos/acme/api");
  });

  it("reads the newest ten, and marks one or all read", () => {
    expect(BELL_LIST_LIMIT).toBe(10);
    expect(bellListPath("org_b")).toBe("/api/orgs/org_b/notifications?limit=10");
    expect(markReadPath("org_b", "n-1")).toBe("/api/orgs/org_b/notifications/n-1/read");
    expect(markAllReadPath("org_b")).toBe("/api/orgs/org_b/notifications/read-all");
    expect(llmConfigPath("org_b")).toBe("/api/orgs/org_b/llm-config");
  });

  it("encodes every id it puts in a path", () => {
    const odd = "org/../x?y";
    expect(bellListPath(odd)).toBe("/api/orgs/org%2F..%2Fx%3Fy/notifications?limit=10");
    expect(markReadPath(odd, "a/b")).toBe("/api/orgs/org%2F..%2Fx%3Fy/notifications/a%2Fb/read");
    expect(markAllReadPath(odd)).toBe("/api/orgs/org%2F..%2Fx%3Fy/notifications/read-all");
    expect(llmConfigPath(odd)).toBe("/api/orgs/org%2F..%2Fx%3Fy/llm-config");
    expect(notificationHref(notification({ outcome: "published", repoFullName: "a?b/c#d" }))).toBe(
      "/repos/a%3Fb/c%23d",
    );
  });
});

describe("unreadBadge", () => {
  it("shows nothing when everything is read, the count up to 99, then 99+", () => {
    expect(unreadBadge(0)).toBeNull();
    expect(unreadBadge(1)).toBe("1");
    expect(unreadBadge(99)).toBe("99");
    expect(unreadBadge(100)).toBe("99+");
  });
});

describe("formatUtc", () => {
  it("prints an instant the same way on the server and in every browser: in UTC", () => {
    expect(formatUtc("2026-11-08T10:15:30.000Z")).toBe("8 Nov 2026, 10:15 UTC");
    expect(formatUtc("2026-01-31T23:59:59.999Z")).toBe("31 Jan 2026, 23:59 UTC");
    // Not "Sept", as Intl's en-GB says under recent ICU data (Node 24) and not under older.
    expect(formatUtc("2026-09-01T00:05:00.000Z")).toBe("1 Sep 2026, 00:05 UTC");
  });
});
