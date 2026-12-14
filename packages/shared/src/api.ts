import { z } from "zod";
import {
  GENERATION_NOTIFICATION_TYPES,
  generationFailure,
  generationNotificationPayload,
  schedulePausedPayload,
} from "./notifications.js";
import { WIKI_SLUG, WIKI_SLUG_MAX_LENGTH, citation } from "./wiki.js";

// The bodies api-service sends and the web-app reads, parsed on both sides.
// Every object but apiError is strict: an unknown key is a writer bug, and on
// these routes it could be a field that was never meant to leave the server (a
// key, a failure's diagnostics). Dates cross as ISO 8601 strings in UTC, which
// is what JSON.stringify makes of a Date.

const id = z.string().min(1);
const timestamp = z.iso.datetime();
const runTrigger = z.enum(["add", "refresh", "scheduled"]);
const visibility = z.enum(["public", "private"]);
const wikiSlug = z.string().max(WIKI_SLUG_MAX_LENGTH).regex(WIKI_SLUG);

/**
 * Every error body: a stable code, and a sentence for the user when there is
 * one. Not strict, unlike the rest: a client that cannot parse an error body
 * loses its code, so a field added to an error later must not cost that.
 */
export const apiError: z.ZodType<{ error: string; message?: string }> = z.object({
  error: z.string().min(1),
  message: z.string().optional(),
});

/**
 * Why a Generation Run failed, as its run row records it: the notification's
 * three fields plus the pipeline step that failed (null when it failed before
 * one started). Never the worker's `detail`, which stays on the revision row.
 */
export const runFailure = generationFailure.extend({
  step: z.string().min(1).nullable(),
});

/**
 * A run in progress. `preparing` lasts until the outline exists; `pages`
 * reports k of n pages saved; `finishing` covers the rest (artifacts,
 * validation, publish).
 */
const runningRun = z
  .strictObject({
    runId: id,
    trigger: runTrigger,
    startedAt: timestamp,
    phase: z.enum(["preparing", "pages", "finishing"]),
    pagesDone: z.int().min(0).nullable(),
    pagesTotal: z.int().min(1).nullable(),
  })
  .superRefine((run, ctx) => {
    if (run.phase === "pages") {
      for (const key of ["pagesDone", "pagesTotal"] as const) {
        if (run[key] === null) {
          ctx.addIssue({
            code: "custom",
            path: [key],
            message: "a run writing pages says how many of how many",
          });
        }
      }
    }
    if (run.pagesDone !== null && run.pagesTotal !== null && run.pagesDone > run.pagesTotal) {
      ctx.addIssue({
        code: "custom",
        path: ["pagesDone"],
        message: "a run cannot have saved more pages than its outline holds",
      });
    }
  });

/**
 * The last run that finished. A failure is recorded only on a failed run, and
 * a failed run may still have none: it finished before failures were recorded.
 */
const finishedRun = z
  .strictObject({
    runId: id,
    trigger: runTrigger,
    status: z.enum(["succeeded", "failed", "cache_hit"]),
    finishedAt: timestamp,
    failure: runFailure.nullable(),
  })
  .superRefine((run, ctx) => {
    if (run.status !== "failed" && run.failure !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["failure"],
        message: `a ${run.status} run carries no failure`,
      });
    }
  });

/**
 * A repository's Generation status for one member: the run going now, the
 * last one that finished, and the member's newest notification about the
 * repository, which also reports an attempt refused before any run existed.
 */
export const generationStatus = z.strictObject({
  running: runningRun.nullable(),
  lastFinished: finishedRun.nullable(),
  lastNotice: z
    .strictObject({
      notificationId: id,
      createdAt: timestamp,
      payload: generationNotificationPayload,
    })
    .nullable(),
});

/** The revision a reader is served; `scope` says whether it is the public one or the org's own. */
export const wikiSummary = z.strictObject({
  revisionId: id,
  commitSha: z.string().min(1),
  publishedAt: timestamp,
  scope: z.enum(["public", "org"]),
});

/** The longest interval an Organization may set for a private schedule: 90 days, in hours. */
export const REFRESH_INTERVAL_HOURS_MAX = 2160;

/** How often a private schedule checks its repository, or null for no schedule. */
const refreshIntervalHours = z.int().min(1).max(REFRESH_INTERVAL_HOURS_MAX).nullable();

/** The body of PUT /api/orgs/:orgId/repos/:repoId/refresh-schedule. */
export const refreshScheduleInput = z.strictObject({ intervalHours: refreshIntervalHours });

/**
 * How a repository's wiki is refreshed without anyone asking. A public repository's is
 * Clavis's own, every 7 days, the same for every Organization. A private one's is the
 * Organization's: off (no interval), or every `intervalHours`, until it pauses for a reason an
 * admin reads and clears by resuming it.
 */
export const refreshSchedule = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("public"),
    nextDueAt: timestamp.nullable(),
    lastCheckedAt: timestamp.nullable(),
  }),
  z.strictObject({
    kind: z.literal("private"),
    intervalHours: refreshIntervalHours,
    nextDueAt: timestamp.nullable(),
    lastCheckedAt: timestamp.nullable(),
    pausedReason: z.string().min(1).nullable(),
  }),
]);

/** One repository of a Workspace, with what is served and how its Generation is going. */
export const workspaceRepo = z.strictObject({
  repoId: id,
  fullName: z.string().min(1),
  visibility,
  defaultBranch: z.string().min(1),
  status: z.enum(["active", "broken"]),
  wiki: wikiSummary.nullable(),
  generation: generationStatus,
  refreshSchedule,
});

export const workspaceRepoList = z.strictObject({ repos: z.array(workspaceRepo) });

/**
 * The entry of the caller's Workspace that a page address names: the repository's id, and its
 * name as stored, which may differ in case from the name asked for.
 */
export const workspaceRepoName = z.strictObject({ repoId: id, fullName: z.string().min(1) });

/** A Refresh's 202, and the Generation an add started. */
export const generationStarted = z.strictObject({ workflowId: id, started: z.boolean() });

/**
 * The add route's body: GitHub's metadata for the repository, its id, and the
 * Generation it started, or null when Temporal could not be reached.
 */
export const repoAdded = z.strictObject({
  repoId: id,
  githubId: id,
  fullName: z.string().min(1),
  visibility,
  defaultBranch: z.string().min(1),
  sizeKb: z.int().min(0),
  cloneUrl: z.string().min(1),
  generation: generationStarted.nullable(),
});

/** A page in the table of contents, in outline order (Overview 0, Architecture 1). */
export const wikiTocEntry = z.strictObject({
  slug: wikiSlug,
  title: z.string().min(1),
  summary: z.string(),
  kind: z.enum(["overview", "architecture", "topic"]),
  position: z.int().min(0),
});

export const wikiView = z.strictObject({
  repo: z.strictObject({ repoId: id, fullName: z.string().min(1) }),
  revision: wikiSummary,
  pages: z.array(wikiTocEntry),
});

export const wikiPage = z.strictObject({
  slug: wikiSlug,
  title: z.string().min(1),
  markdown: z.string(),
  citations: z.array(citation),
  position: z.int().min(0),
});

export const wikiPageResponse = z.strictObject({ wiki: wikiView, page: wikiPage });

/** The most wikis a page of the public listing holds: what it answers when asked for no fewer. */
export const PUBLIC_WIKI_PAGE_MAX = 30;

/** The longest search the public listing accepts, in characters. */
export const PUBLIC_WIKI_QUERY_MAX_LENGTH = 100;

/**
 * One wiki of the public listing: the repository, as GitHub described it at
 * its last add or Refresh (null where GitHub gave no value or said the
 * repository was private, or before either read it), with the served wiki's
 * page count and when it was published. It names no Organization: which ones
 * added a repository is theirs to know.
 */
export const publicWikiEntry = z.strictObject({
  fullName: z.string().min(1),
  description: z.string().nullable(),
  language: z.string().nullable(),
  stars: z.int().min(0).nullable(),
  pageCount: z.int().min(0),
  publishedAt: timestamp,
});

/**
 * A page of the public listing, newest published first. `total` counts every
 * wiki the search matches, on every page; `nextCursor` is null on the last.
 */
export const publicWikiList = z.strictObject({
  wikis: z.array(publicWikiEntry).max(PUBLIC_WIKI_PAGE_MAX),
  total: z.int().min(0),
  nextCursor: z.string().min(1).nullable(),
});

/**
 * A notification about a Generation as the inbox lists it. The payload is read
 * through the schema notify() writes with, and the type must agree with the
 * outcome, as notify() checks before it writes.
 */
export const generationNotificationView = z
  .strictObject({
    id,
    type: z.enum(GENERATION_NOTIFICATION_TYPES),
    payload: generationNotificationPayload,
    readAt: timestamp.nullable(),
    createdAt: timestamp,
  })
  .superRefine((notification, ctx) => {
    const failed = notification.payload.outcome === "failed";
    if ((notification.type === "generation.failed") !== failed) {
      ctx.addIssue({
        code: "custom",
        path: ["type"],
        message: `a ${notification.type} notification cannot report the outcome "${notification.payload.outcome}"`,
      });
    }
  });

/** A paused private schedule as the inbox lists it. */
export const schedulePausedNotificationView = z.strictObject({
  id,
  type: z.literal("refresh.schedule_paused"),
  payload: schedulePausedPayload,
  readAt: timestamp.nullable(),
  createdAt: timestamp,
});

/** A notification as the inbox lists it, of any type; `type` says which payload it carries. */
export const notificationView = z.union([
  generationNotificationView,
  schedulePausedNotificationView,
]);

export const notificationList = z.strictObject({
  notifications: z.array(notificationView),
  unreadCount: z.int().min(0),
  nextCursor: z.string().min(1).nullable(),
});

/** What every member sees of the Organization's LLM Configuration: never the key. */
export const llmConfigView = z.strictObject({
  config: z
    .strictObject({
      provider: z.literal("openrouter"),
      model: z.string().min(1),
      updatedAt: timestamp,
    })
    .nullable(),
  canManage: z.boolean(),
});

/** The longest model id an LLM Configuration accepts, once trimmed. */
export const LLM_MODEL_MAX_LENGTH = 200;

/** The longest API key an LLM Configuration accepts, once trimmed. */
export const LLM_API_KEY_MAX_LENGTH = 500;

/** The body that saves an LLM Configuration. Both fields are trimmed before the limits apply. */
export const llmConfigInput = z.strictObject({
  model: z.string().trim().min(1).max(LLM_MODEL_MAX_LENGTH),
  apiKey: z.string().trim().min(1).max(LLM_API_KEY_MAX_LENGTH),
});

export type ApiError = z.infer<typeof apiError>;
export type RunFailure = z.infer<typeof runFailure>;
export type GenerationStatus = z.infer<typeof generationStatus>;
export type WikiSummary = z.infer<typeof wikiSummary>;
export type WorkspaceRepo = z.infer<typeof workspaceRepo>;
export type RefreshSchedule = z.infer<typeof refreshSchedule>;
export type RefreshScheduleInput = z.infer<typeof refreshScheduleInput>;
export type WorkspaceRepoList = z.infer<typeof workspaceRepoList>;
export type WorkspaceRepoName = z.infer<typeof workspaceRepoName>;
export type RepoAdded = z.infer<typeof repoAdded>;
export type GenerationStarted = z.infer<typeof generationStarted>;
export type WikiTocEntry = z.infer<typeof wikiTocEntry>;
export type WikiView = z.infer<typeof wikiView>;
export type WikiPage = z.infer<typeof wikiPage>;
export type WikiPageResponse = z.infer<typeof wikiPageResponse>;
export type PublicWikiEntry = z.infer<typeof publicWikiEntry>;
export type PublicWikiList = z.infer<typeof publicWikiList>;
export type NotificationView = z.infer<typeof notificationView>;
export type GenerationNotificationView = z.infer<typeof generationNotificationView>;
export type NotificationList = z.infer<typeof notificationList>;
export type LlmConfigView = z.infer<typeof llmConfigView>;
export type LlmConfigInput = z.infer<typeof llmConfigInput>;
