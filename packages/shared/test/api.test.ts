import { describe, expect, it } from "vitest";
import type { z } from "zod";
import {
  apiError,
  generationStarted,
  generationStatus,
  llmConfigInput,
  llmConfigView,
  notificationList,
  notificationView,
  PUBLIC_WIKI_PAGE_MAX,
  publicWikiEntry,
  publicWikiList,
  repoAdded,
  runFailure,
  wikiPage,
  wikiPageResponse,
  wikiSummary,
  wikiTocEntry,
  wikiView,
  workspaceRepo,
  refreshSchedule,
  refreshScheduleInput,
  REFRESH_INTERVAL_HOURS_MAX,
  workspaceRepoList,
  workspaceRepoName,
} from "../src/index.js";

const AT = "2026-11-08T10:15:30.000Z";
const LATER = "2026-11-08T10:19:02.512Z";
const SHA = "0123456789abcdef0123456789abcdef01234567";
const ORG = "qa-org-a";
const REPO_ID = "8a1f0c52-5d0e-4a8e-9a4c-2f1f8f7f6b11";
const REVISION_ID = "0b7c6a8e-1a2b-4c3d-8e9f-0a1b2c3d4e5f";
const WORKFLOW_ID = `generate-wiki:${ORG}:${REPO_ID}`;

const failure = {
  kind: "user_fixable",
  reason: "llm_invalid_key",
  message: "The LLM key was rejected. Update it in the organization's settings.",
  step: "generatePage",
};

const failedPayload = {
  repoId: REPO_ID,
  repoFullName: "acme/widgets",
  revisionId: null,
  outcome: "failed",
  failure: { kind: failure.kind, reason: failure.reason, message: failure.message },
};

const publishedPayload = {
  repoId: REPO_ID,
  repoFullName: "acme/widgets",
  revisionId: REVISION_ID,
  outcome: "published",
  failure: null,
};

const running = {
  runId: "4d3c2b1a-0f9e-4d8c-b7a6-958473625140",
  trigger: "refresh",
  startedAt: AT,
  phase: "pages",
  pagesDone: 3,
  pagesTotal: 11,
};

const lastFinished = {
  runId: "5e4d3c2b-1a0f-4e9d-8c7b-a69584736251",
  trigger: "add",
  status: "failed",
  finishedAt: LATER,
  failure,
};

const status = {
  running,
  lastFinished,
  lastNotice: {
    notificationId: "6f5e4d3c-2b1a-4f0e-9d8c-7b6a59483726",
    createdAt: LATER,
    payload: failedPayload,
  },
};

const summary = { revisionId: REVISION_ID, commitSha: SHA, publishedAt: AT, scope: "public" };

const repo = {
  repoId: REPO_ID,
  fullName: "acme/widgets",
  visibility: "public",
  defaultBranch: "main",
  status: "active",
  wiki: summary,
  generation: status,
  refreshSchedule: { kind: "public", nextDueAt: AT, lastCheckedAt: AT },
};

const privateSchedule = {
  kind: "private",
  intervalHours: 24,
  nextDueAt: AT,
  lastCheckedAt: null,
  pausedReason: "source_unavailable",
};

const tocEntry = {
  slug: "request-routing",
  title: "Request routing",
  summary: "How a request finds its handler.",
  kind: "topic",
  position: 2,
};

const view = {
  repo: { repoId: REPO_ID, fullName: "acme/widgets" },
  revision: summary,
  pages: [
    { slug: "overview", title: "Overview", summary: "What it is.", kind: "overview", position: 0 },
    tocEntry,
  ],
};

const page = {
  slug: "request-routing",
  title: "Request routing",
  markdown: "# Request routing\n\nSee [the overview](./overview).",
  citations: [{ path: "src/router.ts", startLine: 1, endLine: 40 }],
  position: 2,
};

const notification = {
  id: "7a6f5e4d-3c2b-4a1f-8e9d-8c7b6a594837",
  type: "generation.succeeded",
  payload: publishedPayload,
  readAt: null,
  createdAt: AT,
};

/** A wiki of the public listing, as the listing route sends one. */
const listed = {
  fullName: "acme/widgets",
  description: "Widgets for every occasion.",
  language: "TypeScript",
  stars: 1_700,
  pageCount: 14,
  publishedAt: AT,
};

/** Every strict schema with a realistic body, as api-service sends it. */
const strict: Array<{ name: string; schema: z.ZodType; sample: Record<string, unknown> }> = [
  { name: "runFailure", schema: runFailure, sample: failure },
  { name: "generationStatus", schema: generationStatus, sample: status },
  { name: "wikiSummary", schema: wikiSummary, sample: summary },
  { name: "workspaceRepo", schema: workspaceRepo, sample: repo },
  { name: "workspaceRepoList", schema: workspaceRepoList, sample: { repos: [repo] } },
  { name: "refreshSchedule", schema: refreshSchedule, sample: privateSchedule },
  { name: "refreshScheduleInput", schema: refreshScheduleInput, sample: { intervalHours: 24 } },
  {
    name: "repoAdded",
    schema: repoAdded,
    sample: {
      githubId: "1296269",
      fullName: "acme/widgets",
      visibility: "public",
      defaultBranch: "main",
      sizeKb: 2048,
      cloneUrl: "https://github.com/acme/widgets.git",
      repoId: REPO_ID,
      generation: { workflowId: WORKFLOW_ID, started: true },
    },
  },
  {
    name: "generationStarted",
    schema: generationStarted,
    sample: { workflowId: WORKFLOW_ID, started: false },
  },
  { name: "wikiTocEntry", schema: wikiTocEntry, sample: tocEntry },
  { name: "wikiView", schema: wikiView, sample: view },
  { name: "wikiPage", schema: wikiPage, sample: page },
  { name: "wikiPageResponse", schema: wikiPageResponse, sample: { wiki: view, page } },
  { name: "notificationView", schema: notificationView, sample: notification },
  {
    name: "notificationList",
    schema: notificationList,
    sample: { notifications: [notification], unreadCount: 1, nextCursor: notification.id },
  },
  { name: "publicWikiEntry", schema: publicWikiEntry, sample: listed },
  {
    name: "publicWikiList",
    schema: publicWikiList,
    sample: { wikis: [listed], total: 48, nextCursor: "MjAyNi0xMS0wOFQxMDoxNTozMC4wMDAwMDBafA" },
  },
  {
    name: "llmConfigView",
    schema: llmConfigView,
    sample: {
      config: { provider: "openrouter", model: "qwen/qwen3-235b-a22b-2507", updatedAt: AT },
      canManage: true,
    },
  },
  {
    name: "llmConfigInput",
    schema: llmConfigInput,
    sample: { model: "qwen/qwen3-235b-a22b-2507", apiKey: "sk-or-v1-test" },
  },
];

/** Whether `schema` accepts `value`. */
function accepts(schema: z.ZodType, value: unknown): boolean {
  return schema.safeParse(value).success;
}

describe("strict response schemas", () => {
  it.each(strict)("$name accepts a realistic body unchanged", ({ schema, sample }) => {
    expect(schema.parse(sample)).toEqual(sample);
  });

  it.each(strict)("$name rejects an extra key", ({ schema, sample }) => {
    expect(accepts(schema, { ...sample, extra: true })).toBe(false);
  });

  it("rejects an extra key in a nested object", () => {
    expect(accepts(generationStatus, { ...status, running: { ...running, eta: 30 } })).toBe(false);
    expect(accepts(wikiView, { ...view, repo: { ...view.repo, private: false } })).toBe(false);
    expect(accepts(wikiPage, { ...page, citations: [{ ...page.citations[0], sha: SHA }] })).toBe(
      false,
    );
    expect(
      accepts(llmConfigView, {
        config: { provider: "openrouter", model: "m", updatedAt: AT, apiKey: "sk" },
        canManage: false,
      }),
    ).toBe(false);
  });
});

describe("dates", () => {
  it("accepts exactly what JSON.stringify writes for a Date", () => {
    const sent: unknown = JSON.parse(JSON.stringify({ ...summary, publishedAt: new Date() }));
    expect(accepts(wikiSummary, sent)).toBe(true);
  });

  it("rejects a Date object, a date without a time and a Postgres text timestamp", () => {
    for (const publishedAt of [new Date(), "2026-11-08", "2026-11-08 10:15:30+00"]) {
      expect(accepts(wikiSummary, { ...summary, publishedAt })).toBe(false);
    }
  });
});

describe("apiError", () => {
  it("reads an error code with or without a message", () => {
    expect(apiError.parse({ error: "no_wiki" })).toEqual({ error: "no_wiki" });
    expect(apiError.parse({ error: "too_large", message: "Too big." })).toEqual({
      error: "too_large",
      message: "Too big.",
    });
  });

  it("keeps the code of an error body that carries more fields", () => {
    // Not strict: a client that cannot parse an error body loses its code.
    expect(apiError.parse({ error: "forbidden_role", hint: "ask an owner" })).toEqual({
      error: "forbidden_role",
    });
  });

  it("rejects a body with no error code", () => {
    expect(accepts(apiError, { message: "Something went wrong." })).toBe(false);
    expect(accepts(apiError, { error: "" })).toBe(false);
  });
});

describe("generationStatus", () => {
  it("accepts a repository with no run at all", () => {
    const idle = { running: null, lastFinished: null, lastNotice: null };
    expect(generationStatus.parse(idle)).toEqual(idle);
  });

  it("accepts each phase, with counts only once they are known", () => {
    const preparing = { ...running, phase: "preparing", pagesDone: null, pagesTotal: null };
    const finishing = { ...running, phase: "finishing", pagesDone: 11, pagesTotal: 11 };
    for (const run of [preparing, running, finishing]) {
      expect(accepts(generationStatus, { ...status, running: run })).toBe(true);
    }
  });

  it("rejects an unknown phase or trigger", () => {
    expect(
      accepts(generationStatus, { ...status, running: { ...running, phase: "outline" } }),
    ).toBe(false);
    expect(accepts(generationStatus, { ...status, running: { ...running, trigger: "cron" } })).toBe(
      false,
    );
  });

  it("rejects a pages phase without both counts, and more pages done than planned", () => {
    for (const run of [
      { ...running, pagesDone: null },
      { ...running, pagesTotal: null },
      { ...running, pagesDone: 12, pagesTotal: 11 },
      { ...running, pagesDone: 0, pagesTotal: 0 },
      { ...running, pagesDone: -1 },
    ]) {
      expect(accepts(generationStatus, { ...status, running: run })).toBe(false);
    }
  });

  it("carries a failure only on a failed run, which may predate recorded failures", () => {
    const succeeded = { ...lastFinished, status: "succeeded", failure: null };
    const cacheHit = { ...lastFinished, status: "cache_hit", failure: null };
    const failedBefore = { ...lastFinished, failure: null };
    for (const finished of [succeeded, cacheHit, failedBefore]) {
      expect(accepts(generationStatus, { ...status, lastFinished: finished })).toBe(true);
    }
    expect(accepts(generationStatus, { ...status, lastFinished: { ...succeeded, failure } })).toBe(
      false,
    );
  });

  it("rejects a last finished run that is still running", () => {
    const stillRunning = { ...lastFinished, status: "running", failure: null };
    expect(accepts(generationStatus, { ...status, lastFinished: stillRunning })).toBe(false);
  });

  it("accepts a failure recorded before any step ran, and rejects one with diagnostics", () => {
    const early = { ...lastFinished, failure: { ...failure, step: null } };
    expect(accepts(generationStatus, { ...status, lastFinished: early })).toBe(true);
    const withDetail = { ...failure, detail: "connection reset" };
    expect(accepts(runFailure, withDetail)).toBe(false);
  });

  it("reads the notice through the notification payload schema", () => {
    const notice = status.lastNotice;
    const withDetail = { ...failedPayload, failure: { ...failedPayload.failure, detail: "x" } };
    expect(
      accepts(generationStatus, { ...status, lastNotice: { ...notice, payload: withDetail } }),
    ).toBe(false);
    expect(
      accepts(generationStatus, {
        ...status,
        lastNotice: { ...notice, payload: { ...failedPayload, failure: null } },
      }),
    ).toBe(false);
  });
});

describe("wiki schemas", () => {
  it("rejects a page slug the pipeline cannot write", () => {
    for (const slug of ["Request-Routing", "a_b", "", "a".repeat(61), "../x"]) {
      expect(accepts(wikiTocEntry, { ...tocEntry, slug }), slug).toBe(false);
      expect(accepts(wikiPage, { ...page, slug }), slug).toBe(false);
    }
    expect(accepts(wikiTocEntry, { ...tocEntry, slug: "a".repeat(60) })).toBe(true);
  });

  it("rejects an unknown page kind, scope or a negative position", () => {
    expect(accepts(wikiTocEntry, { ...tocEntry, kind: "faq" })).toBe(false);
    expect(accepts(wikiTocEntry, { ...tocEntry, position: -1 })).toBe(false);
    expect(accepts(wikiSummary, { ...summary, scope: "private" })).toBe(false);
  });

  it("rejects a page whose citation has a reversed range", () => {
    const reversed = { path: "src/router.ts", startLine: 40, endLine: 1 };
    expect(accepts(wikiPage, { ...page, citations: [reversed] })).toBe(false);
  });

  it("accepts a page with no citation", () => {
    expect(accepts(wikiPage, { ...page, citations: [] })).toBe(true);
  });
});

describe("notificationView", () => {
  it("accepts a read failure notification", () => {
    const failed = {
      ...notification,
      type: "generation.failed",
      payload: failedPayload,
      readAt: LATER,
    };
    expect(notificationView.parse(failed)).toEqual(failed);
  });

  it("rejects a payload carrying detail, which stays on the revision row", () => {
    const withDetail = { ...failedPayload, failure: { ...failedPayload.failure, detail: "boom" } };
    expect(
      accepts(notificationView, {
        ...notification,
        type: "generation.failed",
        payload: withDetail,
      }),
    ).toBe(false);
  });

  it("rejects an unknown type, and a type that disagrees with the outcome", () => {
    expect(accepts(notificationView, { ...notification, type: "generation.started" })).toBe(false);
    expect(accepts(notificationView, { ...notification, type: "generation.failed" })).toBe(false);
    expect(
      accepts(notificationView, {
        ...notification,
        type: "generation.succeeded",
        payload: failedPayload,
      }),
    ).toBe(false);
    expect(
      accepts(notificationView, {
        ...notification,
        payload: { ...publishedPayload, outcome: "cache_hit" },
      }),
    ).toBe(true);
  });

  it("rejects a negative unread count and an empty cursor", () => {
    const list = { notifications: [], unreadCount: 0, nextCursor: null };
    expect(accepts(notificationList, list)).toBe(true);
    expect(accepts(notificationList, { ...list, unreadCount: -1 })).toBe(false);
    expect(accepts(notificationList, { ...list, nextCursor: "" })).toBe(false);
  });
});

describe("LLM Configuration", () => {
  it("shows no configuration, and never a provider other than OpenRouter", () => {
    expect(accepts(llmConfigView, { config: null, canManage: false })).toBe(true);
    expect(
      accepts(llmConfigView, {
        config: { provider: "bedrock", model: "m", updatedAt: AT },
        canManage: true,
      }),
    ).toBe(false);
  });

  it("trims the model and the key", () => {
    expect(
      llmConfigInput.parse({ model: "  qwen/qwen3-235b-a22b-2507\n", apiKey: " sk " }),
    ).toEqual({ model: "qwen/qwen3-235b-a22b-2507", apiKey: "sk" });
  });

  it("rejects an empty or blank field, and one past its length limit", () => {
    for (const input of [
      { model: "", apiKey: "sk" },
      { model: "m", apiKey: "" },
      { model: "   ", apiKey: "sk" },
      { model: "m", apiKey: "\t \n" },
      { model: "m".repeat(201), apiKey: "sk" },
      { model: "m", apiKey: "k".repeat(501) },
      { model: "m" },
    ]) {
      expect(accepts(llmConfigInput, input)).toBe(false);
    }
    expect(accepts(llmConfigInput, { model: "m".repeat(200), apiKey: "k".repeat(500) })).toBe(true);
    // The limits apply after trimming, so padding around a valid value is fine.
    expect(accepts(llmConfigInput, { model: ` ${"m".repeat(200)} `, apiKey: "k" })).toBe(true);
  });
});

describe("the public listing", () => {
  it("accepts a repository GitHub described with nothing, or that no add has read since", () => {
    const bare = { ...listed, description: null, language: null, stars: null };
    expect(publicWikiEntry.parse(bare)).toEqual(bare);
  });

  it("rejects negative stars, a fractional page count and an empty name", () => {
    expect(accepts(publicWikiEntry, { ...listed, stars: -1 })).toBe(false);
    expect(accepts(publicWikiEntry, { ...listed, pageCount: 1.5 })).toBe(false);
    expect(accepts(publicWikiEntry, { ...listed, fullName: "" })).toBe(false);
  });

  it("holds at most one page of wikis, and a cursor only when it has one", () => {
    const page = (n: number) => ({ wikis: Array.from({ length: n }, () => listed), total: n });
    expect(accepts(publicWikiList, { ...page(PUBLIC_WIKI_PAGE_MAX), nextCursor: null })).toBe(true);
    expect(accepts(publicWikiList, { ...page(PUBLIC_WIKI_PAGE_MAX + 1), nextCursor: null })).toBe(
      false,
    );
    expect(accepts(publicWikiList, { ...page(1), nextCursor: "" })).toBe(false);
  });
});

describe("workspaceRepoName", () => {
  it("holds a repository id and its stored name", () => {
    expect(accepts(workspaceRepoName, { repoId: REPO_ID, fullName: "acme/widgets" })).toBe(true);
  });

  it("refuses an empty name and an extra key", () => {
    expect(accepts(workspaceRepoName, { repoId: REPO_ID, fullName: "" })).toBe(false);
    expect(
      accepts(workspaceRepoName, { repoId: REPO_ID, fullName: "acme/widgets", extra: 1 }),
    ).toBe(false);
  });
});

describe("refreshScheduleInput", () => {
  it("takes a whole number of hours from 1 to 90 days, or null for off", () => {
    for (const intervalHours of [1, 24, REFRESH_INTERVAL_HOURS_MAX, null]) {
      expect(refreshScheduleInput.safeParse({ intervalHours }).success).toBe(true);
    }
    for (const intervalHours of [0, REFRESH_INTERVAL_HOURS_MAX + 1, 1.5, "24", undefined]) {
      expect(refreshScheduleInput.safeParse({ intervalHours }).success).toBe(false);
    }
  });
});
