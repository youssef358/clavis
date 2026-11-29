import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  CHAT_SESSION_LIST_MAX,
  chatQuestion,
  chatSharingInput,
  type ChatSessionList,
  type ChatStatusData,
} from "@clavis/shared";
import { UI_MESSAGE_STREAM_HEADERS, type UIMessageChunk } from "ai";
import {
  ACCOUNTS,
  ANSWER_DELTAS,
  ANSWER_METADATA,
  ASKED_LIST,
  CHAT_LIST,
  CHAT_STARTED,
  NO_CHATS,
  ORG,
  READ_STEPS,
  REPO_IDS,
  ROUTING_SHARED,
  SHARED_LIST,
  SHARED_LIST_CHARLES,
  SLOW_DELTA,
  SLOW_QUESTION,
  STATUS_ANSWERING,
  STATUS_PREPARING,
  STEPS_QUESTION,
  WIKI,
  askedChat,
  chatDetail,
} from "./fixtures";
import { addedFromPublicWiki, keepIdleSockets, personaOf, type StubAnswer } from "./stub-api";

/**
 * An answer the stub streams as the chat service does: these UI message chunks as Server-Sent
 * Events, `everyMs` apart, then `[DONE]`.
 */
export interface StubStream {
  status: 200;
  stream: readonly UIMessageChunk[];
  everyMs: number;
}

/**
 * The chat service's headers for an answer: the AI SDK's, under its own no-transform and
 * X-Accel-Buffering, so no proxy holds the stream back (src/qa/answer.ts).
 */
const STREAM_HEADERS = {
  ...UI_MESSAGE_STREAM_HEADERS,
  "cache-control": "no-cache, no-transform",
  "x-accel-buffering": "no",
};

const ok = (body: unknown): StubAnswer => ({ status: 200, body });
const UNSERVED: StubAnswer = { status: 404, body: { error: "not_found" }, unserved: true };

/** A refusal as the chat service sends one: a JSON `{ error, message }`. */
function refusal(status: number, error: string, message: string): StubAnswer {
  return { status, body: { error, message } };
}

const NO_SESSION = refusal(404, "no_session", "This chat could not be found.");

const BAD_PAGE = refusal(
  400,
  "invalid_query",
  `limit must be a number from 1 to ${CHAT_SESSION_LIST_MAX}, and cursor the nextCursor of a ` +
    "previous page of this list.",
);

/**
 * A page of a session list: `limit` sessions from the `from`th, or `from` null for a cursor
 * that is not one of the stub's own.
 */
interface ListPage {
  from: number | null;
  limit: number;
}

/**
 * The page a list request asks for, or null when its shape is wrong (`invalid_query`): `limit`
 * a number from 1 to CHAT_SESSION_LIST_MAX (all of them when absent), `cursor` not empty. The
 * stub's cursor is the index of the page's first session; the chat service's is opaque as well.
 * A cursor that is not a previous page's nextCursor gives `from` null: the chat service decodes
 * it only after it has looked at the repository.
 */
function listPage(query: URLSearchParams): ListPage | null {
  const limit = query.get("limit");
  const cursor = query.get("cursor");
  if (limit !== null && !/^\d+$/.test(limit)) return null;
  if (cursor === "") return null;
  const size = limit === null ? CHAT_SESSION_LIST_MAX : Number(limit);
  if (size < 1 || size > CHAT_SESSION_LIST_MAX) return null;
  const from = cursor === null ? 0 : /^\d+$/.test(cursor) ? Number(cursor) : null;
  return { from, limit: size };
}

/** That page of a list, with the next page's cursor while more sessions follow. */
function pageOf(list: ChatSessionList, from: number, limit: number): ChatSessionList {
  const end = from + limit;
  return {
    ...list,
    sessions: list.sessions.slice(from, end),
    nextCursor: end < list.sessions.length ? String(end) : null,
  };
}

/** /api/orgs/<org>/repos/<repo>/chat/(sessions|shared)[/<session>[/(messages|sharing)]] */
const CHAT_ROUTE =
  /^\/api\/orgs\/([^/]+)\/repos\/([^/]+)\/chat\/(sessions|shared)(?:\/([^/]+)(?:\/(messages|sharing))?)?$/;

/**
 * An answer's chunks as the chat service streams them: the start, the two transient status
 * parts, one transient part per read or search (`steps`), the answer's text as one text part,
 * and the finish part that carries the answer's metadata. The service sends no model step,
 * tool, reasoning or error chunk for an answer.
 */
function answerChunks(
  deltas: readonly string[],
  steps: readonly ChatStatusData[] = [],
): UIMessageChunk[] {
  return [
    { type: "start" },
    { type: "data-status", data: STATUS_PREPARING, transient: true },
    { type: "data-status", data: STATUS_ANSWERING, transient: true },
    ...steps.map((data): UIMessageChunk => ({ type: "data-status", data, transient: true })),
    { type: "text-start", id: "text-1" },
    ...deltas.map((delta): UIMessageChunk => ({ type: "text-delta", id: "text-1", delta })),
    { type: "text-end", id: "text-1" },
    // The finish part carries the last model step's reason, and a finished answer's last step
    // ends on its call to the answer tool.
    { type: "finish", finishReason: "tool-calls", messageMetadata: ANSWER_METADATA },
  ];
}

/** The answer to any question: what it read, then four pieces, 40 ms apart. */
const ANSWER: StubStream = {
  status: 200,
  stream: answerChunks(ANSWER_DELTAS, READ_STEPS),
  everyMs: 40,
};

/** STEPS_QUESTION's answer: the same, 600 ms apart, so each step can be seen. */
const STEPS_ANSWER: StubStream = { ...ANSWER, everyMs: 600 };

/** SLOW_QUESTION's answer: forty sentences, 250 ms apart, about eleven seconds in all. */
const SLOW_ANSWER: StubStream = {
  status: 200,
  stream: answerChunks(Array.from({ length: 40 }, () => SLOW_DELTA)),
  everyMs: 250,
};

/**
 * The answer to a GET of a session list: a page shape the service refuses comes before the
 * repository, a cursor it cannot decode after it.
 */
function listAnswer(url: string, inWorkspace: boolean, list: ChatSessionList): StubAnswer {
  const page = listPage(new URL(url, "http://stub").searchParams);
  if (page === null) return BAD_PAGE;
  if (!inWorkspace) {
    return refusal(404, "not_in_workspace", "This repository is not in the Workspace.");
  }
  if (page.from === null) return BAD_PAGE;
  return ok(pageOf(list, page.from, page.limit));
}

/** The request's body as JSON, or null when it is not JSON. */
function readJson(body: string): unknown {
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return null;
  }
}

/**
 * The chat service as the chat pages reach it, through the web-app's rewrite: the member's
 * sessions on acme/widgets (one with an answer, a long one that is shared, and the one a new
 * chat starts), listed a page at a time as the chat service pages them (a bad page is
 * `invalid_query`), the chats others shared there (Charles's and a former member's, which Ada
 * reads; Ada's and the former member's for Charles), the sharing of Ada's own chats (`PUT .../sharing`, a body of
 * `{ shared }`), and an answer streamed for any question, which is
 * not kept.
 * A repository of the Workspace that serves no wiki has no chat and cannot start one. A
 * repository outside the Workspace, as every one is for the new Organizations, has no chats to
 * list or start (`not_in_workspace`) and no session (`no_session`). An Organization that added
 * acme/widgets from its public wiki (stub-api.ts) has no chat on it yet, and starts one there,
 * the asker's, which it answers as any other. Signed in means the request
 * carries Better Auth's session cookie, whatever its value; a route the stub does not serve is a
 * 404 marked `unserved`. `body` is the request's body, read for a question or a sharing.
 */
export function answerChat(
  method: string,
  url: string,
  cookie: string | undefined,
  body = "",
): StubAnswer | StubStream {
  const route = CHAT_ROUTE.exec(new URL(url, "http://stub").pathname);
  if (!route) return UNSERVED;
  const persona = personaOf(cookie);
  if (!persona) return { status: 401, body: { error: "unauthenticated" } };

  const [, orgId = "", repoId = "", list, sessionId, messages] = route;
  // Another Organization than the persona's, and an unknown one, look the same (orgContext).
  if (orgId !== ACCOUNTS[persona].organization?.id) {
    return { status: 403, body: { error: "forbidden" } };
  }
  // Acme's Workspace holds its repositories; every other Organization is new, and holds
  // acme/widgets alone once it added it from its public wiki.
  const acme = orgId === ORG.id;
  const inWorkspace = acme
    ? (Object.values(REPO_IDS) as string[]).includes(repoId)
    : repoId === WIKI.repo.repoId && addedFromPublicWiki(orgId);
  // Only acme/widgets serves a wiki, so only it has chats.
  const served = inWorkspace && repoId === WIKI.repo.repoId;
  // An Organization that added it from its public wiki has only the chat its asker started.
  const asked = served && !acme ? askedChat(persona) : null;

  // The chats others shared on the repository, paged as the member's own list is: Charles's and
  // a former member's for Ada, Ada's and the former member's for Charles (the service leaves a
  // reader's own chats out of the list).
  if (list === "shared") {
    if (method !== "GET" || sessionId !== undefined) return UNSERVED;
    const shared = persona === "charles" ? SHARED_LIST_CHARLES : SHARED_LIST;
    return listAnswer(url, inWorkspace, asked ? ASKED_LIST : served ? shared : NO_CHATS);
  }

  if (sessionId === undefined) {
    if (method !== "GET" && method !== "POST") return UNSERVED;
    if (method === "GET") {
      return listAnswer(url, inWorkspace, asked ? ASKED_LIST : served ? CHAT_LIST : NO_CHATS);
    }
    if (!inWorkspace) {
      return refusal(404, "not_in_workspace", "This repository is not in the Workspace.");
    }
    if (!served) return refusal(409, "no_wiki", "This repository has no wiki yet.");
    return { status: 201, body: asked ? asked.session : CHAT_STARTED };
  }

  let detail = served ? chatDetail(sessionId) : null;
  if (asked) detail = sessionId === asked.session.sessionId ? asked : null;
  // Its author shares or unshares one of her chats: the answer is the chat as it is now. The
  // stub keeps nothing, so a later read does not show the change.
  if (messages === "sharing") {
    if (method !== "PUT") return UNSERVED;
    const input = chatSharingInput.safeParse(readJson(body));
    if (!input.success) {
      return refusal(
        400,
        "invalid_body",
        "Send a JSON object with exactly one field, shared: true or false.",
      );
    }
    // Only its author changes who reads a chat: Charles's, which Ada reads, is not hers.
    const own = detail && detail.session.author?.you === true ? detail.session : null;
    if (!own) return NO_SESSION;
    // A chat already shared keeps the day it was first shared.
    const sharedAt = input.data.shared ? (own.sharedAt ?? ROUTING_SHARED.sharedAt) : null;
    return ok({ ...own, sharedAt });
  }
  if (messages === undefined) {
    if (method !== "GET") return UNSERVED;
    return detail ? ok(detail) : NO_SESSION;
  }
  if (method !== "POST") return UNSERVED;
  if (!detail) return NO_SESSION;
  const question = chatQuestion.safeParse(readJson(body));
  if (!question.success) {
    return refusal(400, "invalid_body", "A question holds 1 to 4,000 characters.");
  }
  if (question.data.text === SLOW_QUESTION) return SLOW_ANSWER;
  return question.data.text === STEPS_QUESTION ? STEPS_ANSWER : ANSWER;
}

/** Writes an answer as Server-Sent Events, and stops writing when the reader leaves. */
function stream(response: ServerResponse, answer: StubStream): void {
  response.writeHead(answer.status, STREAM_HEADERS);
  response.flushHeaders();
  let sent = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const next = () => {
    const chunk = answer.stream[sent];
    if (chunk === undefined) {
      response.end("data: [DONE]\n\n");
      return;
    }
    sent += 1;
    response.write(`data: ${JSON.stringify(chunk)}\n\n`);
    timer = setTimeout(next, answer.everyMs);
  };
  // The member stopped the answer, or left the page: the connection closes.
  response.on("close", () => clearTimeout(timer));
  next();
}

/**
 * The stub on 127.0.0.1:`port` (0 picks a free one, given back as `port`). Every request for a
 * route it does not serve, and every request `answerChat` threw on (answered 500), is kept in
 * `unexpected`, so a chat page that starts calling a new route fails the run.
 */
export async function startStubChat(port: number) {
  const unexpected: string[] = [];
  const server = createServer((request, response) => {
    const method = request.method ?? "GET";
    const url = request.url ?? "/";
    const body: Buffer[] = [];
    request.on("data", (chunk: Buffer) => body.push(chunk));
    request.on("end", () => {
      let result: StubAnswer | StubStream;
      try {
        result = answerChat(
          method,
          url,
          request.headers.cookie,
          Buffer.concat(body).toString("utf8"),
        );
        if ("unserved" in result && result.unserved) unexpected.push(`${method} ${url}`);
      } catch (error) {
        // A throw here would crash Playwright's runner, which hosts the stub.
        const message = error instanceof Error ? error.message : String(error);
        unexpected.push(`${method} ${url} (500: ${message})`);
        result = { status: 500, body: { error: "stub_failed" } };
      }
      if ("stream" in result) {
        stream(response, result);
        return;
      }
      response.writeHead(result.status, { "content-type": "application/json" });
      response.end(JSON.stringify(result.body));
    });
  });
  keepIdleSockets(server);
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return {
    port: (server.address() as AddressInfo).port,
    unexpected,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
