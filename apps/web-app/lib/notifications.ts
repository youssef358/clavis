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

/**
 * What happened, in words. A failure adds the sentence the worker wrote for the member, which
 * is never a provider's response body (the payload has no room for one).
 */
export function notificationText(view: NotificationView): string {
  const { repoFullName, outcome, failure } = view.payload;
  switch (outcome) {
    case "published":
      return `The wiki of ${repoFullName} was published.`;
    case "cache_hit":
      return `The wiki of ${repoFullName} is already up to date.`;
    case "failed": {
      // The shared schema guarantees a failure here; the fallback only satisfies the type.
      const reason = failure?.message ?? "The Generation failed.";
      return `The wiki of ${repoFullName} could not be generated. ${reason}`;
    }
  }
}

/** The bell's badge: nothing when all is read, the count, or "99+". */
export function unreadBadge(unreadCount: number): string | null {
  if (unreadCount <= 0) return null;
  return unreadCount > 99 ? "99+" : String(unreadCount);
}
