import {
  CHAT_QUESTION_MAX_CHARS,
  CHAT_REFUSAL_CODES,
  type ChatAnswerMetadata,
  type ChatMessageView,
  type ChatRefusalCode,
  type ChatStatusData,
} from "@clavis/shared";
import type { UIMessage } from "ai";
import { ApiError } from "@/lib/api/errors";
import { repoPagePath } from "@/lib/workspace";

// A chat's addresses, its messages as useChat holds them, and its refusals in words. The chat
// pages (Server Components) import this file as well as the chat's Client Components, so nothing
// here calls the chat service: lib/chat-api.ts does, and only Client Components import it.

const segment = encodeURIComponent;

/**
 * A repository's chat address: it opens the member's most recent chat with the repository, or
 * a new one when they have none. Every chat's address is under it.
 */
export function chatSessionsPath(fullName: string): string {
  return `${repoPagePath(fullName)}/chat`;
}

/** One chat. */
export function chatSessionPath(fullName: string, sessionId: string): string {
  return `${chatSessionsPath(fullName)}/${segment(sessionId)}`;
}

/** The chat service's routes for one repository, reached through the web-app's rewrite. */
export function chatApiBase(orgId: string, repoId: string): string {
  return `/api/orgs/${segment(orgId)}/repos/${segment(repoId)}/chat`;
}

/** GET: the member's sessions (chatSessionList). POST: start one (chatSessionSummary). */
export function chatSessionsApiPath(orgId: string, repoId: string): string {
  return `${chatApiBase(orgId, repoId)}/sessions`;
}

/**
 * GET: the sessions other members shared with the Organization on the repository
 * (chatSessionList).
 */
export function sharedChatsApiPath(orgId: string, repoId: string): string {
  return `${chatApiBase(orgId, repoId)}/shared`;
}

/** GET: one session, its pinned revision's pages and its messages (chatSessionDetail). */
export function chatSessionApiPath(orgId: string, repoId: string, sessionId: string): string {
  return `${chatSessionsApiPath(orgId, repoId)}/${segment(sessionId)}`;
}

/** PUT a chatSharingInput: its author shares the session with the Organization, or stops. */
export function chatSharingApiPath(orgId: string, repoId: string, sessionId: string): string {
  return `${chatSessionApiPath(orgId, repoId, sessionId)}/sharing`;
}

/** POST a chatQuestion: the answer comes back as the AI SDK's UI message stream. */
export function chatMessagesApiPath(orgId: string, repoId: string, sessionId: string): string {
  return `${chatSessionApiPath(orgId, repoId, sessionId)}/messages`;
}

/**
 * A chat message as useChat holds it: an answer's metadata is the shared chatAnswerMetadata,
 * and the stream's one data part is the transient `data-status` (chatStatusData).
 */
export type ClavisChatMessage = UIMessage<ChatAnswerMetadata, { status: ChatStatusData }>;

/** Stored messages, oldest first, as useChat's initial messages: one text part each. */
export function toChatMessages(messages: ChatMessageView[]): ClavisChatMessage[] {
  return messages.map((view) => ({
    id: view.id,
    role: view.role,
    metadata: view.metadata ?? undefined,
    parts: [{ type: "text", text: view.text, state: "done" }],
  }));
}

/**
 * A message's text. An answer that took several model steps streams one text part per step,
 * so the parts are joined as paragraphs; a part holding only whitespace is left out.
 */
export function messageText(message: ClavisChatMessage): string {
  return message.parts
    .flatMap((part) => (part.type === "text" && part.text.trim() !== "" ? [part.text] : []))
    .join("\n\n");
}

/** Said where a new chat cannot start because nothing is served yet. */
export const NO_WIKI_TEXT =
  "This repository has no wiki yet. Chat opens once its first wiki is published.";

/**
 * What the member is told for each refusal of the chat service, by its code: every code of the
 * shared list has its words here, or the type check fails.
 */
const REFUSALS: Record<ChatRefusalCode, string> = {
  no_wiki: NO_WIKI_TEXT,
  refresh_required:
    "This repository reads as public on GitHub now. Refresh it, then start a new chat.",
  // No route of the chat service sends it; the shared list holds the code.
  llm_config_missing: "Chat on this private repository is not available just now. Try again later.",
  visibility_check_failed:
    "Clavis could not check the repository on GitHub just now. Try again in a moment.",
  not_in_workspace: "This repository is not in the organization's Workspace.",
  no_session: "This chat could not be found.",
  session_closed:
    "This chat is closed: the wiki it is based on is no longer published. Start a new chat to keep asking.",
  answer_in_progress:
    "An answer is still being written in this chat. Wait for it to finish, then ask again.",
  chat_quota_exceeded:
    "This organization has asked as many questions as it can in 24 hours. Try again later.",
  question_budget_spent:
    "This organization has used today's budget for questions on Clavis's key. Try again later.",
  invalid_body: `A question holds 1 to ${CHAT_QUESTION_MAX_CHARS.toLocaleString("en-US")} characters.`,
  invalid_query: "Clavis could not read more chats. Reload the page.",
};

function isRefusalCode(code: string): code is ChatRefusalCode {
  return (CHAT_REFUSAL_CODES as readonly string[]).includes(code);
}

/**
 * The sentence for a failed chat call: the web-app's own words for a refusal it knows, else the
 * ApiError's message (the service's, or a generic one for an outage), else `fallback` for
 * anything the chat service did not answer (a bug, or a stream that broke off).
 */
export function chatFailureMessage(caught: unknown, fallback: string): string {
  if (!(caught instanceof ApiError)) return fallback;
  return isRefusalCode(caught.code) ? REFUSALS[caught.code] : caught.message;
}

/**
 * How a chat's author is named: their name, or "a former member" when their account no longer
 * exists. `marked` adds "(former member)" to the name of one who has left the Organization.
 * Lower case: a heading that starts a sentence capitalises it.
 */
export function authorName(
  author: { name: string | null; former: boolean },
  marked = false,
): string {
  if (author.name === null) return "a former member";
  return marked && author.former ? `${author.name} (former member)` : author.name;
}

/**
 * The words a question about a wiki page starts with, which name the page for the answer agent:
 * `About the page "Request routing": `. A wiki page's box sends them before the question while
 * its chip is kept, and an empty chat's chips put them in the composer.
 */
export function aboutPage(title: string): string {
  return `About the page "${title}": `;
}

/** The topic pages an empty chat offers to ask about, besides the overview and architecture. */
export const ASK_ABOUT_TOPICS = 6;

/**
 * The pages an empty chat offers to ask about: the overview and the architecture (their slugs
 * are fixed) and the first ASK_ABOUT_TOPICS topic pages, in the wiki's order.
 */
export function askAboutPages<Page extends { slug: string }>(pages: readonly Page[]): Page[] {
  const offered: Page[] = [];
  let topics = 0;
  for (const page of pages) {
    if (page.slug === "overview" || page.slug === "architecture") {
      offered.push(page);
    } else if (topics < ASK_ABOUT_TOPICS) {
      offered.push(page);
      topics += 1;
    }
  }
  return offered;
}

/**
 * A composer's text with the opening words of a question about the page: the text the member
 * wrote stays after them, and the opening words of another page, if it starts with them, are
 * replaced.
 */
export function withAboutPage(draft: string, title: string): string {
  return aboutPage(title) + draft.replace(/^About the page "[^\r\n]*?":(?: |$)/, "");
}
