import "client-only";
import {
  chatSessionDetail,
  chatSessionList,
  chatSessionSummary,
  type ChatSessionDetail,
  type ChatSessionList,
  type ChatSessionSummary,
} from "@clavis/shared";
import { clientGet, clientSend } from "@/lib/api/client";
import {
  chatSessionApiPath,
  chatSessionsApiPath,
  chatSharingApiPath,
  sharedChatsApiPath,
} from "@/lib/chat";

// The chat service's JSON routes, called from the browser through the web-app's rewrite. Only
// Client Components import this file: no Server Component calls the chat service.

/**
 * One page of the member's sessions on the repository, newest activity first, and what a new
 * chat pins: `limit` sessions (the chat service's own page size without it), after `cursor`,
 * the previous page's `nextCursor`.
 */
export function listChatSessions(
  orgId: string,
  repoId: string,
  page: { limit?: number; cursor?: string | null } = {},
): Promise<ChatSessionList> {
  return readPage(chatSessionsApiPath(orgId, repoId), page);
}

/**
 * One page of the sessions other members shared with the Organization on the repository, newest
 * activity first, paged as listChatSessions is.
 */
export function listSharedChatSessions(
  orgId: string,
  repoId: string,
  page: { limit?: number; cursor?: string | null } = {},
): Promise<ChatSessionList> {
  return readPage(sharedChatsApiPath(orgId, repoId), page);
}

function readPage(
  path: string,
  page: { limit?: number; cursor?: string | null },
): Promise<ChatSessionList> {
  const query = new URLSearchParams();
  if (page.limit !== undefined) query.set("limit", String(page.limit));
  if (page.cursor != null) query.set("cursor", page.cursor);
  const search = query.toString();
  return clientGet(search === "" ? path : `${path}?${search}`, chatSessionList);
}

/** Shares one of the member's sessions with the Organization (`shared`), or stops sharing it. */
export function setChatSharing(
  orgId: string,
  repoId: string,
  sessionId: string,
  shared: boolean,
): Promise<ChatSessionSummary> {
  return clientSend(
    "PUT",
    chatSharingApiPath(orgId, repoId, sessionId),
    { shared },
    chatSessionSummary,
  );
}

/**
 * Starts a session pinned to the wiki the repository serves now. Throws an ApiError when the
 * chat service refuses, its code one of the shared CHAT_REFUSAL_CODES.
 */
export function startChatSession(orgId: string, repoId: string): Promise<ChatSessionSummary> {
  return clientSend("POST", chatSessionsApiPath(orgId, repoId), undefined, chatSessionSummary);
}

/**
 * One session the member may read (their own, or one another member shared): the pinned
 * revision's pages and the messages, oldest first.
 */
export function loadChatSession(
  orgId: string,
  repoId: string,
  sessionId: string,
): Promise<ChatSessionDetail> {
  return clientGet(chatSessionApiPath(orgId, repoId, sessionId), chatSessionDetail);
}
