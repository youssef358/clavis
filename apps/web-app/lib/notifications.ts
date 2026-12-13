import type { NotificationView } from "@clavis/shared";
import { repoPagePath } from "@/lib/workspace";

/** The bell lists the newest ten notifications; its badge counts every unread one. */
export const BELL_LIST_LIMIT = 10;

/** The bell reads the list again this often, and whenever the window regains focus. */
export const BELL_REFRESH_MS = 30_000;

function inboxPath(orgId: string): string {
  return `/api/orgs/${encodeURIComponent(orgId)}/notifications`;
}

/** The signed-in member's newest notifications in the Organization, as the bell reads them. */
export function bellListPath(orgId: string): string {
  return `${inboxPath(orgId)}?limit=${BELL_LIST_LIMIT}`;
}

export function markReadPath(orgId: string, notificationId: string): string {
  return `${inboxPath(orgId)}/${encodeURIComponent(notificationId)}/read`;
}

export function markAllReadPath(orgId: string): string {
  return `${inboxPath(orgId)}/read-all`;
}

/** The repository's page in the Organization's Workspace, where its Generation status is. */
export function notificationHref(view: NotificationView): string {
  return repoPagePath(view.payload.repoFullName);
}

/** Why a private schedule paused, by the reason the dispatcher recorded. */
const PAUSE_REASONS: Record<string, string> = {
  source_unavailable: "Clavis can no longer read the repository",
  repo_too_large: "the repository is now too large to document",
  repo_replaced: "its name now belongs to another repository",
};

/**
 * What happened, in words. A failure adds the sentence the worker wrote for the member, which
 * is never a provider's response body (the payload has no room for one). A run a private
 * schedule started says so first.
 */
export function notificationText(view: NotificationView): string {
  if (view.type === "refresh.schedule_paused") {
    const { repoFullName, reason } = view.payload;
    const why = PAUSE_REASONS[reason];
    const resume = "An admin can resume it on the repository's page.";
    return why === undefined
      ? `Automatic refresh of ${repoFullName} is paused. ${resume}`
      : `Automatic refresh of ${repoFullName} is paused: ${why}. ${resume}`;
  }
  const { repoFullName, outcome, failure, trigger } = view.payload;
  const wiki = trigger === "scheduled" ? `Scheduled refresh: the wiki of` : "The wiki of";
  switch (outcome) {
    case "published":
      return `${wiki} ${repoFullName} was published.`;
    case "cache_hit":
      return `${wiki} ${repoFullName} is already up to date.`;
    case "failed": {
      // The shared schema guarantees a failure here; the fallback only satisfies the type.
      const reason = failure?.message ?? "The Generation failed.";
      return `${wiki} ${repoFullName} could not be generated. ${reason}`;
    }
  }
}

/** The bell's badge: nothing when all is read, the count, or "99+". */
export function unreadBadge(unreadCount: number): string | null {
  if (unreadCount <= 0) return null;
  return unreadCount > 99 ? "99+" : String(unreadCount);
}
