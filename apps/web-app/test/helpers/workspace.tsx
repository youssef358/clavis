import {
  generationStatus,
  workspaceRepo,
  workspaceRepoList,
  workspaceRepoName,
  type GenerationStatus,
  type WorkspaceRepo,
  type WorkspaceRepoList,
  type WorkspaceRepoName,
} from "@clavis/shared";
import { render } from "@testing-library/react";
import type { ReactNode } from "react";
import { SWRConfig } from "swr";

// Workspace fixtures shaped as api-service sends them, and parsed with the shared schemas, so
// a fixture the API could never send fails here rather than passing a test.

export const ORG_ID = "org_a";
export const REPO_IDS = {
  is: "0b6c3d1e-6f1a-4f43-9a4e-0d2a7c1b9e01",
  secret: "0b6c3d1e-6f1a-4f43-9a4e-0d2a7c1b9e02",
  gone: "0b6c3d1e-6f1a-4f43-9a4e-0d2a7c1b9e03",
} as const;

export const T0 = "2026-11-08T09:00:00.000Z";
export const T1 = "2026-11-08T09:05:00.000Z";
export const T2 = "2026-11-08T09:10:00.000Z";

export function status(fields: Partial<GenerationStatus> = {}): GenerationStatus {
  return generationStatus.parse({ running: null, lastFinished: null, lastNotice: null, ...fields });
}

export function running(
  phase: "preparing" | "pages" | "finishing",
  pages: [done: number, total: number] | null = null,
  trigger: "add" | "refresh" = "refresh",
): GenerationStatus["running"] {
  return {
    runId: "run_now",
    trigger,
    startedAt: T1,
    phase,
    pagesDone: pages?.[0] ?? null,
    pagesTotal: pages?.[1] ?? null,
  };
}

export function finished(
  outcome: "succeeded" | "failed" | "cache_hit",
  at = T0,
  failure: string | null = outcome === "failed" ? "The repository could not be cloned." : null,
): GenerationStatus["lastFinished"] {
  return {
    runId: `run_${outcome}`,
    trigger: "add",
    status: outcome,
    finishedAt: at,
    failure:
      failure === null
        ? null
        : { kind: "user_fixable", reason: "clone_failed", message: failure, step: "clone" },
  };
}

export function notice(
  outcome: "published" | "cache_hit" | "failed",
  at = T2,
  message = "This organization used its generations for today. Try again tomorrow.",
): GenerationStatus["lastNotice"] {
  return {
    notificationId: `notice_${outcome}`,
    createdAt: at,
    payload: {
      repoId: REPO_IDS.is,
      repoFullName: "sindresorhus/is",
      revisionId: outcome === "failed" ? null : "rev_1",
      outcome,
      failure:
        outcome === "failed" ? { kind: "user_fixable", reason: "quota_exceeded", message } : null,
    },
  };
}

/** A schedule that matches the repository's visibility: the Platform's, or an Organization's, off. */
function scheduleFor(visibility: WorkspaceRepo["visibility"]): WorkspaceRepo["refreshSchedule"] {
  return visibility === "public"
    ? { kind: "public", nextDueAt: null, lastCheckedAt: null }
    : {
        kind: "private",
        intervalHours: null,
        nextDueAt: null,
        lastCheckedAt: null,
        pausedReason: null,
      };
}

export function repo(fields: Partial<WorkspaceRepo> = {}): WorkspaceRepo {
  return workspaceRepo.parse({
    repoId: REPO_IDS.is,
    fullName: "sindresorhus/is",
    visibility: "public",
    defaultBranch: "main",
    status: "active",
    wiki: { revisionId: "rev_1", commitSha: "4fd3b9a1c2", publishedAt: T0, scope: "public" },
    generation: status({ lastFinished: finished("succeeded") }),
    refreshSchedule: scheduleFor(fields.visibility ?? "public"),
    ...fields,
  });
}

export function list(...repos: WorkspaceRepo[]): WorkspaceRepoList {
  return workspaceRepoList.parse({ repos });
}

/** api-service's answer to the lookup of a Workspace entry by name. */
export function workspaceEntry(fullName: string, repoId: string): WorkspaceRepoName {
  return workspaceRepoName.parse({ repoId, fullName });
}

/**
 * That lookup as routes of the services fake (test/helpers/chat.ts): the address's spelling
 * (`asked`, the stored one by default) answers the entry stored as `fullName`.
 */
export function lookup(
  fullName: string,
  repoId: string,
  asked: string = fullName,
): Record<string, () => Response> {
  const entry = workspaceEntry(fullName, repoId);
  return { [`GET /api/orgs/${ORG_ID}/workspace/${asked}`]: () => Response.json(entry) };
}

/** Renders with an SWR cache of its own, so no test sees another's data. */
export function renderWithSwr(ui: ReactNode) {
  return render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>{ui}</SWRConfig>,
  );
}
