import { randomUUID } from "node:crypto";
import { format } from "node:util";
import {
  CHAT_QUESTION_MAX_CHARS,
  CHAT_SESSION_LIST_MAX,
  apiError,
  chatSessionDetail,
  chatSessionList,
  chatSessionSummary,
  type ChatAnswerMetadata,
} from "@clavis/shared";
import { createUIMessageStreamResponse, type UIMessageChunk } from "ai";
import { DrizzleQueryError, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionUser } from "../src/auth/org-context.js";
import { createChatApp, type ChatAppDeps } from "../src/chat/app.js";
import { withOrgContext, type Db } from "../src/db/client.js";
import { chatSessions } from "../src/db/schema.js";
import type { TokenUsage } from "../src/llm/usage.js";
import type { AnswerOutcome, AnswerRequest } from "../src/qa/answer.js";
import {
  addQuestion,
  createChatSession,
  saveAnswer,
  type ChatTarget,
  type StoredSession,
} from "../src/qa/sessions.js";
import type { ChatStartResult } from "../src/qa/start.js";
import { quarantinePublicRevisions } from "../src/wiki/store.js";
import { resetTestDb, seedOrganizations, seedUser, setupTestDb } from "./helpers/test-db.js";
import { WIKI_SHA, insertRepo, publishWiki } from "./helpers/wiki-fixture.js";

const ORG = "org_chat";
/** Another Organization: its rows never show through ORG's routes, nor ORG's through its. */
const OTHER_ORG = "org_chat_other";
const USER = "user_chat";
/** Another member of ORG: a Chat Session is visible only to the member who started it. */
const COLLEAGUE = "user_chat_colleague";
/** A member of OTHER_ORG only. */
const OUTSIDER = "user_chat_outsider";

/**
 * Where requests arrive: the web-app rewrites the chat routes to the chat
 * service's own port, so the request URL's origin is never the browser's.
 */
const CHAT = "http://localhost:3002";
const PUBLIC_ORIGIN = "http://localhost:3000";
/** The commit a newer wiki of `lib` was generated from. */
const NEWER_SHA = "9b2c1e0f4a7d6c5b3e2f1a0d9c8b7a6f5e4d3c2b";

const ANSWERED: ChatAnswerMetadata = {
  outcome: "answered",
  mode: "source",
  citations: [{ path: "src/auth.ts", startLine: 3, endLine: 18 }],
  wikiPages: [{ slug: "overview", title: "Title of overview" }],
  notice: null,
};
const USAGE: TokenUsage = {
  inputTokens: 5_400,
  outputTokens: 120,
  totalTokens: 5_520,
  cacheReadTokens: 0,
  reasoningTokens: 0,
};
const MODEL_USED = "openrouter:qwen/qwen3-235b-a22b-2507";

/** A short answer as createAnswerer streams one: a text part with the `answer` call's id, then the finish part's metadata. */
const ANSWER_CHUNKS: UIMessageChunk[] = [
  { type: "start", messageId: "answer-1" },
  { type: "text-start", id: "call-1" },
  { type: "text-delta", id: "call-1", delta: "Sign-in goes " },
  { type: "text-delta", id: "call-1", delta: "through GitHub." },
  { type: "text-end", id: "call-1" },
  { type: "finish", finishReason: "tool-calls", messageMetadata: ANSWERED },
];

let db: Db;
let close: () => Promise<void>;
/** In ORG's Workspace, public, with a public wiki: most sessions are on it. */
let lib: string;
let libRevision: string;
/** In ORG's Workspace too, with its own wiki: a session on it is not a session on `lib`. */
let tools: string;
let toolsRevision: string;
/** In ORG's Workspace, with no wiki. */
let empty: string;
/** In OTHER_ORG's Workspace only. */
let elsewhere: string;

const getSession = vi.fn<(headers: Headers) => Promise<SessionUser | null>>();
/** startChatSession's stand-in: each test says what the real one would answer. */
const start = vi.fn<(target: ChatTarget) => Promise<ChatStartResult>>();
/** createAnswerer's stand-in: each test says what the real one would answer. */
const answer = vi.fn<(request: AnswerRequest) => Promise<AnswerOutcome>>();

function signedIn(userId: string | null) {
  getSession.mockImplementation(() => Promise.resolve(userId ? { user: { id: userId } } : null));
}

function app(deps: Partial<ChatAppDeps> = {}) {
  return createChatApp({ db, getSession, publicOrigin: PUBLIC_ORIGIN, start, answer, ...deps });
}

function sessionsUrl(repoId: string, orgId = ORG): string {
  return `${CHAT}/api/orgs/${orgId}/repos/${repoId}/chat/sessions`;
}

function get(url: string) {
  return app().request(url);
}

/** A write as the web-app's client sends every one: typed JSON, which no form can produce. */
function post(url: string, body: unknown = {}) {
  return app().request(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** A refusal: its status, its error code, and a message for the member. */
async function expectRefusal(res: Response, status: number, error: string) {
  expect(res.status).toBe(status);
  const body = apiError.parse(await res.json());
  expect(body.error).toBe(error);
  expect(body.message).toEqual(expect.stringMatching(/\w/));
}

/** A Chat Session as startChatSession leaves one: pinned to a revision of the repository. */
function sessionOn(repoId: string, revisionId: string, userId = USER): Promise<StoredSession> {
  return createChatSession(db, { orgId: ORG, userId, repoId, revisionId });
}

/** The UI message stream createAnswerer returns, with its no-transform headers. */
function streamed(chunks: UIMessageChunk[]): Response {
  return createUIMessageStreamResponse({
    stream: new ReadableStream<UIMessageChunk>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    }),
    headers: { "cache-control": "no-cache, no-transform", "x-accel-buffering": "no" },
  });
}

function logged(spy: { mock: { calls: unknown[][] } }): string {
  return spy.mock.calls.map((args) => format(...args)).join("\n");
}

beforeAll(() => {
  ({ db, close } = setupTestDb());
});

beforeEach(async () => {
  await resetTestDb();
  await seedOrganizations([ORG, OTHER_ORG]);
  await seedUser(USER, [ORG]);
  await seedUser(COLLEAGUE, [ORG]);
  await seedUser(OUTSIDER, [OTHER_ORG]);
  lib = await insertRepo(db, { fullName: "acme/chat-lib", visibility: "public", orgs: [ORG] });
  libRevision = await publishWiki(db, { repoId: lib, orgId: null });
  tools = await insertRepo(db, { fullName: "acme/chat-tools", visibility: "public", orgs: [ORG] });
  toolsRevision = await publishWiki(db, { repoId: tools, orgId: null });
  empty = await insertRepo(db, { fullName: "acme/chat-empty", visibility: "public", orgs: [ORG] });
  elsewhere = await insertRepo(db, {
    fullName: "acme/chat-elsewhere",
    visibility: "public",
    orgs: [OTHER_ORG],
  });
  getSession.mockReset();
  start.mockReset();
  answer.mockReset();
  signedIn(USER);
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await close();
});

describe("the chat service's routes", () => {
  it("serves a health check without asking for a session", async () => {
    const res = await get(`${CHAT}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
    expect(getSession).not.toHaveBeenCalled();
  });

  it("serves no /api/auth/* and none of the API's routes", async () => {
    for (const [method, path] of [
      ["GET", "/api/auth/get-session"],
      ["POST", "/api/auth/sign-out"],
      ["GET", `/api/orgs/${ORG}/repos`],
      ["GET", `/api/orgs/${ORG}/repos/${lib}/wiki`],
      ["POST", `/api/orgs/${ORG}/repos/${lib}/refresh`],
      ["GET", `/api/orgs/${ORG}/notifications`],
    ] as const) {
      const res = await app().request(`${CHAT}${path}`, {
        method,
        headers: { "content-type": "application/json" },
        ...(method === "POST" ? { body: "{}" } : {}),
      });
      expect(res.status).toBe(404);
    }
  });
});

describe("GET …/chat/sessions", () => {
  it("lists only the member's own sessions on this repository, newest activity first", async () => {
    const older = await sessionOn(lib, libRevision);
    const newer = await sessionOn(lib, libRevision);
    await sessionOn(lib, libRevision, COLLEAGUE);
    await sessionOn(tools, toolsRevision);
    // A question is activity: it moves its session to the top and titles it.
    const asked = await addQuestion(db, {
      orgId: ORG,
      sessionId: older.id,
      text: "How does sign-in work?",
      limit: 200,
    });
    expect(asked.kind).toBe("added");

    const res = await get(sessionsUrl(lib));

    expect(res.status).toBe(200);
    const list = chatSessionList.parse(await res.json());
    expect(list.sessions.map((session) => session.sessionId)).toEqual([older.id, newer.id]);
    expect(list.sessions[0]).toMatchObject({
      revisionId: libRevision,
      commitSha: WIKI_SHA,
      title: "How does sign-in work?",
      stale: false,
      closed: false,
    });
    expect(list.sessions[1]?.title).toBeNull();
    expect(list.current).toEqual({ revisionId: libRevision, commitSha: WIKI_SHA });
  });

  it("shows another member only their own sessions", async () => {
    await sessionOn(lib, libRevision);
    const theirs = await sessionOn(lib, libRevision, COLLEAGUE);
    signedIn(COLLEAGUE);
    const list = chatSessionList.parse(await (await get(sessionsUrl(lib))).json());
    expect(list.sessions.map((session) => session.sessionId)).toEqual([theirs.id]);
  });

  it("marks a session pinned to an older wiki stale, and offers the newer one", async () => {
    const session = await sessionOn(lib, libRevision);
    // A Refresh published a newer wiki; the session keeps its ground truth.
    const newer = await publishWiki(db, { repoId: lib, orgId: null, commitSha: NEWER_SHA });

    const list = chatSessionList.parse(await (await get(sessionsUrl(lib))).json());

    expect(list.sessions).toHaveLength(1);
    expect(list.sessions[0]).toMatchObject({
      sessionId: session.id,
      revisionId: libRevision,
      commitSha: WIKI_SHA,
      stale: true,
      closed: false,
    });
    expect(list.current).toEqual({ revisionId: newer, commitSha: NEWER_SHA });
  });

  it("marks a session closed once its wiki is quarantined, with nothing to pin anew", async () => {
    const session = await sessionOn(lib, libRevision);
    // The repository turned private: the reconciliation quarantines its public wikis.
    await quarantinePublicRevisions(db, lib);

    const list = chatSessionList.parse(await (await get(sessionsUrl(lib))).json());

    expect(list.sessions).toEqual([
      expect.objectContaining({ sessionId: session.id, closed: true, stale: false }),
    ]);
    expect(list.current).toBeNull();
  });

  it("lists nothing and no current wiki for a repository with no wiki", async () => {
    const res = await get(sessionsUrl(empty));
    expect(res.status).toBe(200);
    expect(chatSessionList.parse(await res.json())).toEqual({
      sessions: [],
      current: null,
      nextCursor: null,
    });
  });

  it("pages the list: `limit` sessions, then the next page from `cursor`", async () => {
    const oldest = await sessionOn(lib, libRevision);
    const middle = await sessionOn(lib, libRevision);
    const newest = await sessionOn(lib, libRevision);

    const first = chatSessionList.parse(await (await get(`${sessionsUrl(lib)}?limit=2`)).json());
    expect(first.sessions.map((session) => session.sessionId)).toEqual([newest.id, middle.id]);
    expect(first.current).toEqual({ revisionId: libRevision, commitSha: WIKI_SHA });
    expect(first.nextCursor).toEqual(expect.any(String));

    const cursor = encodeURIComponent(first.nextCursor ?? "");
    const rest = chatSessionList.parse(
      await (await get(`${sessionsUrl(lib)}?limit=2&cursor=${cursor}`)).json(),
    );
    expect(rest.sessions.map((session) => session.sessionId)).toEqual([oldest.id]);
    expect(rest.nextCursor).toBeNull();
  });

  it("is 400 invalid_query for a limit out of range or a malformed cursor", async () => {
    for (const query of [
      "limit=0",
      `limit=${CHAT_SESSION_LIST_MAX + 1}`,
      "limit=two",
      "limit=",
      "cursor=not-a-cursor",
    ]) {
      await expectRefusal(await get(`${sessionsUrl(lib)}?${query}`), 400, "invalid_query");
    }
  });

  it("is 404 not_in_workspace for a repository outside the Workspace, a malformed id included", async () => {
    for (const repoId of [elsewhere, randomUUID(), "not-a-uuid"]) {
      await expectRefusal(await get(sessionsUrl(repoId)), 404, "not_in_workspace");
    }
  });
});

describe("POST …/chat/sessions", () => {
  it("starts a session for this member and answers its summary", async () => {
    start.mockImplementation(async (target) => ({
      kind: "started",
      session: await createChatSession(db, { ...target, revisionId: libRevision }),
    }));

    const res = await post(sessionsUrl(lib));

    expect(res.status).toBe(201);
    expect(start).toHaveBeenCalledExactlyOnceWith({ orgId: ORG, userId: USER, repoId: lib });
    const summary = chatSessionSummary.parse(await res.json());
    expect(summary).toMatchObject({
      revisionId: libRevision,
      commitSha: WIKI_SHA,
      title: null,
      stale: false,
      closed: false,
    });
    const list = chatSessionList.parse(await (await get(sessionsUrl(lib))).json());
    expect(list.sessions).toEqual([summary]);
  });

  it.each<[ChatStartResult, number, string]>([
    [{ kind: "not_in_workspace" }, 404, "not_in_workspace"],
    [{ kind: "no_wiki" }, 409, "no_wiki"],
    [{ kind: "refresh_required" }, 409, "refresh_required"],
  ])("answers a start that is %o with %i %s", async (result, status, error) => {
    start.mockResolvedValue(result);
    await expectRefusal(await post(sessionsUrl(lib)), status, error);
  });

  it("never starts anything for a malformed repository id", async () => {
    await expectRefusal(await post(sessionsUrl("not-a-uuid")), 404, "not_in_workspace");
    expect(start).not.toHaveBeenCalled();
  });

  it("is 503 when the visibility check cannot complete, logged without the error's own fields", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    start.mockRejectedValue(
      Object.assign(new Error("git ls-remote failed: Could not resolve host: github.com"), {
        token: "ghs_installation_token_test",
      }),
    );

    await expectRefusal(await post(sessionsUrl(lib)), 503, "visibility_check_failed");

    const text = logged(errors);
    expect(text).toContain("Could not resolve host: github.com");
    expect(text).not.toContain("ghs_installation_token_test");
  });

  it("is the 500 every route gives for a failed query, logging only the database's reason", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    start.mockRejectedValue(
      new DrizzleQueryError(
        'insert into "chat_sessions" values ($1)',
        ["a-parameter-never-logged"],
        new Error("deadlock detected"),
      ),
    );

    const res = await post(sessionsUrl(lib));

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "internal_error" });
    expect(logged(errors)).toBe(
      `POST /api/orgs/${ORG}/repos/${lib}/chat/sessions: a database query failed: deadlock detected`,
    );
  });
});

describe("GET …/chat/sessions/:sessionId", () => {
  it("shows the session, its repository, its wiki's pages and its messages, oldest first", async () => {
    const session = await sessionOn(lib, libRevision);
    await addQuestion(db, {
      orgId: ORG,
      sessionId: session.id,
      text: "How does sign-in work?",
      limit: 200,
    });
    await saveAnswer(db, {
      orgId: ORG,
      sessionId: session.id,
      text: "Sign-in goes through GitHub.",
      metadata: ANSWERED,
      usage: USAGE,
      modelUsed: MODEL_USED,
      keySource: "platform",
    });

    const res = await get(`${sessionsUrl(lib)}/${session.id}`);

    expect(res.status).toBe(200);
    const body = await res.text();
    // Token usage and the model stay on the answer's row.
    expect(body).not.toContain("inputTokens");
    expect(body).not.toContain(MODEL_USED);
    const detail = chatSessionDetail.parse(JSON.parse(body));
    expect(detail.repo).toEqual({ repoId: lib, fullName: "acme/chat-lib" });
    expect(detail.session).toMatchObject({
      sessionId: session.id,
      revisionId: libRevision,
      commitSha: WIKI_SHA,
      title: "How does sign-in work?",
      stale: false,
      closed: false,
    });
    expect(detail.pages).toEqual([
      { slug: "overview", title: "Title of overview" },
      { slug: "architecture", title: "Title of architecture" },
    ]);
    expect(detail.messages.map(({ role, text, metadata }) => ({ role, text, metadata }))).toEqual([
      { role: "user", text: "How does sign-in work?", metadata: null },
      { role: "assistant", text: "Sign-in goes through GitHub.", metadata: ANSWERED },
    ]);
  });

  it("skips an answer whose stored metadata breaks the contract, naming only its id", async () => {
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const session = await sessionOn(lib, libRevision);
    await addQuestion(db, { orgId: ORG, sessionId: session.id, text: "Why?", limit: 200 });
    const answerId = await saveAnswer(db, {
      orgId: ORG,
      sessionId: session.id,
      text: "Because.",
      metadata: ANSWERED,
      usage: USAGE,
      modelUsed: MODEL_USED,
      keySource: "platform",
    });
    await withOrgContext(db, ORG, (tx) =>
      tx.execute(sql`UPDATE chat_messages SET metadata = '{"outcome":"perhaps"}'::jsonb
                     WHERE id = ${answerId}`),
    );

    const res = await get(`${sessionsUrl(lib)}/${session.id}`);

    expect(res.status).toBe(200);
    const detail = chatSessionDetail.parse(await res.json());
    expect(detail.messages.map((message) => message.role)).toEqual(["user"]);
    // Once, by the store that read it.
    expect(warnings).toHaveBeenCalledExactlyOnceWith(
      `chat message ${answerId}: metadata skipped, it does not match the answer contract`,
    );
    expect(logged(warnings)).not.toContain("perhaps");
  });

  it("is 404 no_session for anyone else's session, another repository's, and unknown ids", async () => {
    const colleagues = await sessionOn(lib, libRevision, COLLEAGUE);
    const onTools = await sessionOn(tools, toolsRevision);
    for (const sessionId of [colleagues.id, onTools.id, randomUUID(), "not-a-uuid"]) {
      await expectRefusal(await get(`${sessionsUrl(lib)}/${sessionId}`), 404, "no_session");
    }
  });

  it("hides an Organization's sessions from its other Organizations' routes", async () => {
    // The session is OUTSIDER's own, started in ORG: through OTHER_ORG's routes only
    // the Organization scope (RLS) can hide it.
    const session = await sessionOn(lib, libRevision, OUTSIDER);
    signedIn(OUTSIDER);
    await expectRefusal(
      await get(`${sessionsUrl(lib, OTHER_ORG)}/${session.id}`),
      404,
      "no_session",
    );
    // Nor is that member let into ORG's routes at all.
    const res = await get(`${sessionsUrl(lib)}/${session.id}`);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "forbidden" });
  });
});

describe("POST …/chat/sessions/:sessionId/messages", () => {
  it("hands the question to the answerer and passes its stream through untouched", async () => {
    const session = await sessionOn(lib, libRevision);
    answer.mockImplementation(() =>
      Promise.resolve({ kind: "stream", response: streamed(ANSWER_CHUNKS) }),
    );

    const res = await post(`${sessionsUrl(lib)}/${session.id}/messages`, {
      text: "  How does sign-in work?  ",
    });

    const expected = streamed(ANSWER_CHUNKS);
    expect(res.status).toBe(expected.status);
    expect(Object.fromEntries(res.headers)).toEqual(Object.fromEntries(expected.headers));
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    expect(res.headers.get("cache-control")).toBe("no-cache, no-transform");
    const body = await res.text();
    expect(body).toBe(await expected.text());
    expect(body).toContain('"delta":"through GitHub."');

    expect(answer).toHaveBeenCalledOnce();
    const [request] = answer.mock.calls[0] ?? [];
    expect(request?.session).toEqual(session);
    expect(request?.question).toBe("How does sign-in work?");
  });

  it("gives the answerer the request's signal: a member who stops or leaves aborts the answer", async () => {
    const session = await sessionOn(lib, libRevision);
    let signal: AbortSignal | undefined;
    answer.mockImplementation((request) => {
      signal = request.signal;
      return Promise.resolve({ kind: "stream", response: streamed(ANSWER_CHUNKS) });
    });
    const leaving = new AbortController();
    const request = new Request(`${sessionsUrl(lib)}/${session.id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "Why?" }),
      signal: leaving.signal,
    });

    const res = await app().request(request);

    expect(res.status).toBe(200);
    expect(signal).toBe(request.signal);
    expect(signal?.aborted).toBe(false);
    leaving.abort();
    expect(signal?.aborted).toBe(true);
  });

  it.each<[AnswerOutcome, number, string]>([
    [{ kind: "session_closed" }, 409, "session_closed"],
    [{ kind: "busy" }, 409, "answer_in_progress"],
    [{ kind: "quota_exceeded", limit: 200 }, 429, "chat_quota_exceeded"],
    [{ kind: "question_budget_spent" }, 429, "question_budget_spent"],
  ])("answers %o with %i %s", async (outcome, status, error) => {
    const session = await sessionOn(lib, libRevision);
    answer.mockResolvedValue(outcome);
    await expectRefusal(
      await post(`${sessionsUrl(lib)}/${session.id}/messages`, { text: "Why?" }),
      status,
      error,
    );
  });

  it("tells the member the chat Guardrail's limit", async () => {
    const session = await sessionOn(lib, libRevision);
    answer.mockResolvedValue({ kind: "quota_exceeded", limit: 30 });
    const res = await post(`${sessionsUrl(lib)}/${session.id}/messages`, { text: "Why?" });
    expect(res.status).toBe(429);
    expect(apiError.parse(await res.json()).message).toMatch(/30 questions in the last 24 hours/);
  });

  it("tells the member the Organization's question budget on Clavis's key is spent", async () => {
    const session = await sessionOn(lib, libRevision);
    answer.mockResolvedValue({ kind: "question_budget_spent" });
    const res = await post(`${sessionsUrl(lib)}/${session.id}/messages`, { text: "Why?" });
    expect(res.status).toBe(429);
    expect(apiError.parse(await res.json())).toEqual({
      error: "question_budget_spent",
      message:
        "This organization has used today's budget for questions on Clavis's key. " +
        "Try again later.",
    });
  });

  it("is 400 invalid_body for anything but one question, before the answerer runs", async () => {
    const session = await sessionOn(lib, libRevision);
    const url = `${sessionsUrl(lib)}/${session.id}/messages`;
    for (const body of [
      {},
      { text: "" },
      { text: "   " },
      { text: 42 },
      { text: "x".repeat(CHAT_QUESTION_MAX_CHARS + 1) },
      // The server owns the history: a browser that sends one is refused.
      { text: "Why?", messages: [{ role: "user", text: "Earlier" }] },
      "Why?",
      null,
    ]) {
      await expectRefusal(await post(url, body), 400, "invalid_body");
    }
    const notJson = await app().request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not json",
    });
    await expectRefusal(notJson, 400, "invalid_body");
    expect(answer).not.toHaveBeenCalled();
  });

  it("is 404 no_session for anyone else's session, another repository's, and unknown ids", async () => {
    const colleagues = await sessionOn(lib, libRevision, COLLEAGUE);
    const onTools = await sessionOn(tools, toolsRevision);
    for (const sessionId of [colleagues.id, onTools.id, randomUUID(), "not-a-uuid"]) {
      await expectRefusal(
        await post(`${sessionsUrl(lib)}/${sessionId}/messages`, { text: "Why?" }),
        404,
        "no_session",
      );
    }
    // OUTSIDER's own session in ORG, asked through OTHER_ORG's routes: RLS hides the row.
    const mine = await sessionOn(lib, libRevision, OUTSIDER);
    signedIn(OUTSIDER);
    await expectRefusal(
      await post(`${sessionsUrl(lib, OTHER_ORG)}/${mine.id}/messages`, { text: "Why?" }),
      404,
      "no_session",
    );
    expect(answer).not.toHaveBeenCalled();
  });
});

describe("CSRF, sessions and membership", () => {
  it("refuses a text/plain question before any session or membership lookup", async () => {
    const session = await sessionOn(lib, libRevision);
    // What <form enctype="text/plain"> on another origin can send: a body that
    // parses as JSON.
    const res = await app().request(`${sessionsUrl(lib)}/${session.id}/messages`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify({ text: "Why?" }),
    });
    expect(res.status).toBe(403);
    // hono/csrf's own refusal: plain text, not orgContext's JSON 403.
    expect(await res.text()).toBe("Forbidden");
    expect(getSession).not.toHaveBeenCalled();
    expect(answer).not.toHaveBeenCalled();
  });

  it("refuses a bodyless start with no content-type, and a form from any other origin", async () => {
    const bodyless = await app().request(sessionsUrl(lib), { method: "POST" });
    expect(bodyless.status).toBe(403);
    for (const origin of ["https://evil.example", CHAT, "null"]) {
      const res = await app().request(sessionsUrl(lib), {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", origin },
        body: "x=1",
      });
      expect(res.status).toBe(403);
    }
    expect(start).not.toHaveBeenCalled();
  });

  it("lets a form post from the configured public origin through to the route", async () => {
    const session = await sessionOn(lib, libRevision);
    const url = `${sessionsUrl(lib)}/${session.id}/messages`;
    const form = (origin: string, publicOrigin?: string) =>
      app(publicOrigin ? { publicOrigin } : {}).request(url, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", origin },
        body: "text=Why%3F",
      });
    // Past CSRF, the route reads JSON only.
    await expectRefusal(await form(PUBLIC_ORIGIN), 400, "invalid_body");
    await expectRefusal(
      await form("https://clavis.example", "https://clavis.example"),
      400,
      "invalid_body",
    );
    expect((await form(PUBLIC_ORIGIN, "https://clavis.example")).status).toBe(403);
  });

  it("is 401 on every chat route without a session", async () => {
    const session = await sessionOn(lib, libRevision);
    signedIn(null);
    for (const res of [
      await get(sessionsUrl(lib)),
      await post(sessionsUrl(lib)),
      await get(`${sessionsUrl(lib)}/${session.id}`),
      await post(`${sessionsUrl(lib)}/${session.id}/messages`, { text: "Why?" }),
    ]) {
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "unauthenticated" });
    }
    expect(start).not.toHaveBeenCalled();
    expect(answer).not.toHaveBeenCalled();
  });

  it("is 403 for a non-member and for an Organization that does not exist, alike", async () => {
    signedIn(OUTSIDER);
    for (const res of [await get(sessionsUrl(lib)), await post(sessionsUrl(lib))]) {
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "forbidden" });
    }
    signedIn(USER);
    const unknown = await get(sessionsUrl(lib, "org_chat_nope"));
    expect(unknown.status).toBe(403);
    expect(await unknown.json()).toEqual({ error: "forbidden" });
    expect(start).not.toHaveBeenCalled();
  });

  it("is a plain 500 when something else fails, logged without the error's own fields", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    getSession.mockRejectedValue(
      Object.assign(new Error("the session store broke"), { apiKey: "sk-or-v1-secret" }),
    );

    const res = await get(sessionsUrl(lib));

    expect(res.status).toBe(500);
    expect(await res.text()).toBe("Internal Server Error");
    const text = logged(errors);
    expect(text).toContain(`GET /api/orgs/${ORG}/repos/${lib}/chat/sessions failed:`);
    expect(text).toContain("the session store broke");
    expect(text).not.toContain("sk-or-v1-secret");
  });
});

describe("sharing a chat with the Organization", () => {
  function sharingUrl(sessionId: string): string {
    return `${sessionsUrl(lib)}/${sessionId}/sharing`;
  }

  function put(url: string, body: unknown) {
    return app().request(url, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  const sharedUrl = () => `${CHAT}/api/orgs/${ORG}/repos/${lib}/chat/shared`;

  it("lets its author share it and stop sharing it, and says so in the session's summary", async () => {
    const session = await sessionOn(lib, libRevision);
    const shared = await put(sharingUrl(session.id), { shared: true });
    expect(shared.status).toBe(200);
    expect(chatSessionSummary.parse(await shared.json())).toMatchObject({
      sessionId: session.id,
      sharedAt: expect.any(String) as unknown,
      author: { name: USER, you: true, former: false },
    });
    const unshared = await put(sharingUrl(session.id), { shared: false });
    expect(chatSessionSummary.parse(await unshared.json()).sharedAt).toBeNull();
  });

  it("is no one else's to share, and refuses a body it does not take", async () => {
    const session = await sessionOn(lib, libRevision);
    signedIn(COLLEAGUE);
    await expectRefusal(await put(sharingUrl(session.id), { shared: true }), 404, "no_session");
    signedIn(USER);
    const refused = await put(sharingUrl(session.id), { shared: "yes" });
    expect(refused.status).toBe(400);
    expect(apiError.parse(await refused.json())).toMatchObject({
      error: "invalid_body",
      message: "Send a JSON object with exactly one field, shared: true or false.",
    });
    // Under another repository's path the author's own chat is not found either.
    await expectRefusal(
      await put(`${sessionsUrl(tools)}/${session.id}/sharing`, { shared: true }),
      404,
      "no_session",
    );
  });

  it("names no author of a chat whose account no longer exists", async () => {
    const orphan = await sessionOn(lib, libRevision, "user_chat_gone");
    await withOrgContext(db, ORG, (tx) =>
      tx.update(chatSessions).set({ sharedAt: new Date() }).where(eq(chatSessions.id, orphan.id)),
    );

    signedIn(COLLEAGUE);
    const list = chatSessionList.parse(await (await get(sharedUrl())).json());
    expect(list.sessions.map(({ author }) => author)).toEqual([
      { name: null, you: false, former: true },
    ]);
  });

  it("lists the chats others shared on the repository, with their authors", async () => {
    const session = await sessionOn(lib, libRevision);
    await put(sharingUrl(session.id), { shared: true });
    // A former member's shared chat stays, named as theirs.
    await seedUser("user_chat_former");
    const former = await sessionOn(lib, libRevision, "user_chat_former");
    await withOrgContext(db, ORG, (tx) =>
      tx.update(chatSessions).set({ sharedAt: new Date() }).where(eq(chatSessions.id, former.id)),
    );

    signedIn(COLLEAGUE);
    const res = await get(sharedUrl());
    expect(res.status).toBe(200);
    const list = chatSessionList.parse(await res.json());
    expect(
      list.sessions
        .map(({ sessionId, author }) => ({ sessionId, author }))
        .sort((a, b) => a.sessionId.localeCompare(b.sessionId)),
    ).toEqual(
      [
        { sessionId: session.id, author: { name: USER, you: false, former: false } },
        {
          sessionId: former.id,
          author: { name: "user_chat_former", you: false, former: true },
        },
      ].sort((a, b) => a.sessionId.localeCompare(b.sessionId)),
    );

    // Its author finds their own shared chat in their own list, marked shared.
    signedIn(USER);
    const own = chatSessionList.parse(await (await get(sessionsUrl(lib))).json());
    expect(own.sessions.find((summary) => summary.sessionId === session.id)?.sharedAt).toEqual(
      expect.any(String),
    );
    const others = chatSessionList.parse(await (await get(sharedUrl())).json());
    expect(others.sessions.map((summary) => summary.sessionId)).toEqual([former.id]);
  });

  it("lets a member read a shared chat, never ask in it, and not read it once unshared", async () => {
    const session = await sessionOn(lib, libRevision);
    await addQuestion(db, { orgId: ORG, sessionId: session.id, text: "Why?", limit: 200 });
    await saveAnswer(db, {
      orgId: ORG,
      sessionId: session.id,
      text: "Because.",
      metadata: ANSWERED,
      usage: USAGE,
      modelUsed: MODEL_USED,
      keySource: "platform",
    });
    await put(sharingUrl(session.id), { shared: true });

    signedIn(COLLEAGUE);
    const res = await get(`${sessionsUrl(lib)}/${session.id}`);
    expect(res.status).toBe(200);
    const detail = chatSessionDetail.parse(await res.json());
    expect(detail.session.author).toEqual({ name: USER, you: false, former: false });
    expect(detail.messages.map(({ role, text }) => ({ role, text }))).toEqual([
      { role: "user", text: "Why?" },
      { role: "assistant", text: "Because." },
    ]);
    await expectRefusal(
      await post(`${sessionsUrl(lib)}/${session.id}/messages`, { text: "Mine too?" }),
      404,
      "no_session",
    );
    expect(answer).not.toHaveBeenCalled();

    signedIn(USER);
    await put(sharingUrl(session.id), { shared: false });
    signedIn(COLLEAGUE);
    await expectRefusal(await get(`${sessionsUrl(lib)}/${session.id}`), 404, "no_session");
  });

  it("shows no shared chat to another Organization", async () => {
    const session = await sessionOn(lib, libRevision);
    await put(sharingUrl(session.id), { shared: true });
    signedIn(OUTSIDER);
    await expectRefusal(
      await get(`${sessionsUrl(lib, OTHER_ORG)}/${session.id}`),
      404,
      "no_session",
    );
    expect((await get(sharedUrl())).status).toBe(403);
  });
});
