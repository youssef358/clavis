import {
  chatAnswerMetadata,
  chatMessageView,
  chatSessionDetail,
  chatSessionList,
  chatSessionSummary,
  type ChatAnswerMetadata,
  type ChatMessageView,
  type ChatSessionDetail,
  type ChatSessionList,
  type ChatSessionSummary,
} from "@clavis/shared";
import { urlOf } from "./next";
import { ORG_ID, REPO_IDS } from "./workspace";
import { accountOf } from "./account";

// Chat fixtures shaped as the chat service sends them and parsed with the shared schemas, so a
// fixture the service could never send fails here rather than passing a test; and a fake of
// the services behind the web-app's origin.

export const REPO_ID = REPO_IDS.is;
export const FULL_NAME = "sindresorhus/is";

/** The commit a session is pinned to, and the one the repository serves now. */
export const PINNED_SHA = "4fd3b9a1c2e5d6f708192a3b4c5d6e7f80912a3b";
export const SERVED_SHA = "9a8b7c6d5e4f30211203f4e5d6c7b8a9f0e1d2c3";

export const REVISION_IDS = {
  pinned: "7d1e2f3a-4b5c-4d6e-8f70-81920a1b2c01",
  served: "7d1e2f3a-4b5c-4d6e-8f70-81920a1b2c02",
} as const;

export const SESSION_IDS = {
  routing: "5f0c1d2e-3a4b-4c5d-8e6f-7a8b9c0d1e01",
  untitled: "5f0c1d2e-3a4b-4c5d-8e6f-7a8b9c0d1e02",
  closed: "5f0c1d2e-3a4b-4c5d-8e6f-7a8b9c0d1e03",
  started: "5f0c1d2e-3a4b-4c5d-8e6f-7a8b9c0d1e04",
} as const;

export const MESSAGE_IDS = {
  q1: "6a1b2c3d-4e5f-4a6b-9c7d-8e9f0a1b2c01",
  a1: "6a1b2c3d-4e5f-4a6b-9c7d-8e9f0a1b2c02",
  q2: "6a1b2c3d-4e5f-4a6b-9c7d-8e9f0a1b2c03",
  a2: "6a1b2c3d-4e5f-4a6b-9c7d-8e9f0a1b2c04",
} as const;

/** The pinned revision's pages, in position order. */
export const PAGES = [
  { slug: "overview", title: "Overview" },
  { slug: "request-routing", title: "Request routing" },
];

/** Better Auth's get-session body, for the pages' server-side checks. */
export const SIGNED_IN = {
  session: { id: "s", token: "t", userId: "user_1", expiresAt: "2026-11-20T10:00:00.000Z" },
  user: { id: "user_1", name: "Ada Lovelace", email: "ada@example.com", image: null },
};
/** The reader's account: an admin of Acme (lib/organizations reads it on every page). */
export const ACCOUNT = accountOf({ id: ORG_ID, name: "Acme" });

export function summary(fields: Partial<ChatSessionSummary> = {}): ChatSessionSummary {
  return chatSessionSummary.parse({
    sessionId: SESSION_IDS.routing,
    revisionId: REVISION_IDS.pinned,
    commitSha: PINNED_SHA,
    title: "How are routes matched?",
    createdAt: "2026-11-13T09:00:00.000Z",
    lastMessageAt: "2026-11-13T09:05:00.000Z",
    stale: false,
    closed: false,
    ...fields,
  });
}

/** The member's sessions; a new chat pins the served revision unless told otherwise. */
export function sessions(
  list: ChatSessionSummary[],
  current: ChatSessionList["current"] = { revisionId: REVISION_IDS.pinned, commitSha: PINNED_SHA },
): ChatSessionList {
  return chatSessionList.parse({ sessions: list, current });
}

/** An answer's metadata: answered from the code unless told otherwise. */
export function metadata(fields: Partial<ChatAnswerMetadata> = {}): ChatAnswerMetadata {
  return chatAnswerMetadata.parse({
    outcome: "answered",
    mode: "source",
    citations: [{ path: "src/router.ts", startLine: 12, endLine: 40 }],
    wikiPages: [{ slug: "request-routing", title: "Request routing" }],
    notice: null,
    ...fields,
  });
}

export function question(
  id: string,
  text: string,
  createdAt = "2026-11-13T09:01:00.000Z",
): ChatMessageView {
  return chatMessageView.parse({ id, role: "user", text, metadata: null, createdAt });
}

export function answer(
  id: string,
  text: string,
  answerMetadata: ChatAnswerMetadata = metadata(),
  createdAt = "2026-11-13T09:02:00.000Z",
): ChatMessageView {
  return chatMessageView.parse({
    id,
    role: "assistant",
    text,
    metadata: answerMetadata,
    createdAt,
  });
}

export function detail(fields: Partial<ChatSessionDetail> = {}): ChatSessionDetail {
  return chatSessionDetail.parse({
    repo: { repoId: REPO_ID, fullName: FULL_NAME },
    session: summary(),
    pages: PAGES,
    messages: [],
    ...fields,
  });
}

type Route = (init: RequestInit | undefined) => Response | Promise<Response>;

/**
 * A fake of the services behind the web-app's origin, the chat service and api-service: each
 * request is answered by its method and path, whatever its origin (the browser's are
 * same-origin paths, a Server Component's go to API_INTERNAL_URL), and anything else is a 404
 * with an error body, as both services answer an unknown route.
 */
export function services(
  routes: Record<string, Route>,
): (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> {
  return (input, init) => {
    const { pathname } = new URL(urlOf(input), "http://localhost:3000");
    const route = routes[`${init?.method ?? "GET"} ${pathname}`];
    return Promise.resolve(
      route ? route(init) : Response.json({ error: "not_found" }, { status: 404 }),
    );
  };
}

/** A request's JSON body, as the service reads it. */
export function jsonBody(init: RequestInit | undefined): unknown {
  return typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
}
