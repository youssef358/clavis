import {
  CHAT_QUESTION_MAX_CHARS,
  CHAT_SESSION_LIST_MAX,
  chatQuestion,
  chatSharingInput,
  type ChatRefusalCode,
  type ChatMessageView,
  type ChatSessionDetail,
  type ChatSessionList,
  type ChatSessionSummary,
} from "@clavis/shared";
import { Hono, type Context } from "hono";
import { csrf } from "hono/csrf";
import { z } from "zod";
import { orgContext, type OrgEnv, type SessionUser } from "../auth/org-context.js";
import { describeAuthors, lockAccountMembership } from "../auth/organizations.js";
import type { Db } from "../db/client.js";
import { InvalidCursorError } from "../db/cursor.js";
import { failedQueryReason } from "../db/query-error.js";
import { isUuid } from "../db/uuid.js";
import { redactForLog } from "../llm/redact.js";
import type { AnswerOutcome, AnswerRequest } from "../qa/answer.js";
import { loadGrounding, loadPinnedRevision, type PinnedRevision } from "../qa/grounding.js";
import {
  listChatMessages,
  listChatSessions,
  listSharedChatSessions,
  loadChatSession,
  loadReadableChatSession,
  shareChatSession,
  type ChatSessionPage,
  type ChatTarget,
  type StoredMessage,
  type StoredSession,
} from "../qa/sessions.js";
import type { ChatStartResult } from "../qa/start.js";
import { isInWorkspace } from "../repos/list.js";
import { getServingRevision } from "../wiki/store.js";

export interface ChatAppDeps {
  db: Db;
  /** The session a request's cookie names: createSessionReader's reader; injectable for tests. */
  getSession: (headers: Headers) => Promise<SessionUser | null>;
  /** The origin browsers use (ChatConfig.publicOrigin): CSRF compares Origin with it. */
  publicOrigin: string;
  /** startChatSession, with its dependencies bound. */
  start: (target: ChatTarget) => Promise<ChatStartResult>;
  /** createAnswerer's answerer. */
  answer: (request: AnswerRequest) => Promise<AnswerOutcome>;
}

/**
 * Each refusal's status and what any client is told; the chat Guardrail's
 * refusal, which names its limit, is quotaExceeded. `as const` keeps the
 * statuses literal so Hono accepts them as status codes, and `satisfies` makes
 * a refusal code of the shared list that has no entry here a type error.
 */
const FAILURE = {
  invalid_body: {
    status: 400,
    message:
      "Send a JSON object with exactly one field, text: your question, 1 to " +
      `${CHAT_QUESTION_MAX_CHARS} characters.`,
  },
  invalid_query: {
    status: 400,
    message:
      `limit must be a number from 1 to ${CHAT_SESSION_LIST_MAX}, and cursor the nextCursor ` +
      "of a previous page of this list.",
  },
  not_in_workspace: {
    status: 404,
    message: "This repository is not in this organization's workspace. Add it first.",
  },
  no_session: {
    status: 404,
    message: "There is no chat by that id for this repository, or it is not yours.",
  },
  no_wiki: {
    status: 409,
    message: "This repository has no published wiki yet, so there is nothing to chat with.",
  },
  refresh_required: {
    status: 409,
    message:
      "This repository now reads as public on GitHub. Refresh it first, so Clavis can check " +
      "that it is still the same repository, then start a chat.",
  },
  session_closed: {
    status: 409,
    message:
      "The wiki this chat was grounded in is no longer served, so the chat is read only. " +
      "Start a new chat.",
  },
  answer_in_progress: {
    status: 409,
    message: "This chat is still answering your last question. Wait for it, or stop it.",
  },
  // No route sends it: a private repository whose Organization has no LLM Configuration is
  // answered on Clavis's key. The shared list of refusal codes holds the code, so it has an
  // entry here, worded as the web-app words it.
  llm_config_missing: {
    status: 422,
    message: "Chat on this private repository is not available just now. Try again later.",
  },
  question_budget_spent: {
    status: 429,
    message:
      "This organization has used today's budget for questions on Clavis's key. Try again later.",
  },
  visibility_check_failed: {
    status: 503,
    message: "GitHub could not be reached to check this repository. Try again in a few minutes.",
  },
} as const satisfies Record<
  Exclude<ChatRefusalCode, "chat_quota_exceeded">,
  { status: number; message: string }
>;

type FailureCode = keyof typeof FAILURE;

/**
 * A page of the session list: `limit`, 1 to CHAT_SESSION_LIST_MAX (the
 * default), and `cursor`, the previous page's `nextCursor`. Other parameters
 * are ignored (a cache-buster, say).
 */
const sessionListQuery = z.object({
  limit: z
    .string()
    .regex(/^\d+$/)
    .transform(Number)
    .pipe(z.int().min(1).max(CHAT_SESSION_LIST_MAX))
    .optional(),
  cursor: z.string().min(1).optional(),
});

function fail(c: Context, code: FailureCode, message: string = FAILURE[code].message) {
  return c.json({ error: code, message }, FAILURE[code].status);
}

/** The chat Guardrail's refusal: nothing was stored, and the message names the limit. */
function quotaExceeded(limit: number): { error: ChatRefusalCode; message: string } {
  return {
    error: "chat_quota_exceeded",
    message:
      `This organization has asked ${limit} questions in the last 24 hours, the most its ` +
      "chat allows. Try again later.",
  };
}

type ChatAuthorView = NonNullable<ChatSessionSummary["author"]>;

/** A session as a member sees it, against what the repository serves now. */
function toSummary(
  session: StoredSession,
  pinned: PinnedRevision,
  servedRevisionId: string | null,
  author: ChatAuthorView,
): ChatSessionSummary {
  return {
    sessionId: session.id,
    revisionId: session.revisionId,
    commitSha: pinned.commitSha,
    title: session.title,
    createdAt: session.createdAt.toISOString(),
    lastMessageAt: session.lastMessageAt.toISOString(),
    // A Refresh never changes a session's ground truth: the session stays open,
    // and the member is told a newer wiki exists.
    stale: servedRevisionId !== null && servedRevisionId !== session.revisionId,
    // Quarantined after a visibility flip, or otherwise no longer published:
    // the session is read only.
    closed: pinned.status !== "published",
    sharedAt: session.sharedAt?.toISOString() ?? null,
    author,
  };
}

/**
 * Stored messages as the browser reads them, oldest first. An answer whose
 * metadata no longer parses (listChatMessages returns it with null, and warns
 * once, naming only its id) is skipped: chatMessageView needs an answer's
 * metadata, and the row's text was never checked against it.
 */
function toMessageViews(messages: StoredMessage[]): ChatMessageView[] {
  const views: ChatMessageView[] = [];
  for (const message of messages) {
    if (message.role === "assistant" && message.metadata === null) continue;
    views.push({
      id: message.id,
      role: message.role,
      text: message.text,
      metadata: message.role === "user" ? null : message.metadata,
      createdAt: message.createdAt.toISOString(),
    });
  }
  return views;
}

/**
 * The chat service's routes; chat runs in a process of its own, apart from the
 * API. Browsers reach them only through the web-app's rewrite, with the API's
 * session cookie, and they answer exactly the route table of the chat service:
 * no /api/auth/*, none of the API's routes.
 */
export function createChatApp(deps: ChatAppDeps): Hono<OrgEnv> {
  const { db } = deps;
  const app = new Hono<OrgEnv>();

  // As the API's: a failed query's message and stack quote its parameters, so
  // only the database's reason is logged, and no response echoes anything.
  app.onError((error, c) => {
    // An HTTPException (the CSRF refusal, for one) carries its own response.
    if ("getResponse" in error) {
      const res = error.getResponse();
      return c.newResponse(res.body, res);
    }
    const reason = failedQueryReason(error);
    if (reason !== null) {
      console.error(`${c.req.method} ${c.req.path}: a database query failed: ${reason}`);
      return c.json({ error: "internal_error" }, 500);
    }
    console.error(`${c.req.method} ${c.req.path} failed:`, redactForLog(error));
    return c.text("Internal Server Error", 500);
  });

  app.get("/health", (c) => c.json({ status: "ok" }));

  // The API's CSRF rule: an unsafe request whose content-type a form can
  // produce, or that has none, must come from the public origin. Requests
  // arrive through the web-app's rewrite, so the request URL's own origin is
  // never the browser's. Registered before orgContext, so a forged request is
  // refused before any session or membership lookup.
  app.use("/api/orgs/*", csrf({ origin: deps.publicOrigin }));
  app.use("/api/orgs/:orgId/*", orgContext({ db, getSession: deps.getSession }));

  /** The pinned revision of a session; chat_sessions.revision_id guarantees it exists. */
  const pinnedRevision = async (orgId: string, revisionId: string): Promise<PinnedRevision> => {
    const pinned = await loadPinnedRevision(db, { orgId, revisionId });
    if (!pinned) throw new Error(`The pinned revision ${revisionId} of a Chat Session is missing.`);
    return pinned;
  };

  /** The revision getServingRevision serves the Organization now, or null. */
  const servedRevisionId = async (orgId: string, repoId: string): Promise<string | null> =>
    (await getServingRevision(db, { orgId, repoId }))?.revisionId ?? null;

  /**
   * The member's own session under this repository's path, or null for
   * anything else: another member's, another Organization's (RLS hides it),
   * another repository's, an unknown id and a malformed one alike.
   */
  const findSession = async (
    target: { orgId: string; userId: string; repoId: string },
    sessionId: string,
  ): Promise<StoredSession | null> => {
    if (!isUuid(sessionId)) return null;
    const session = await loadChatSession(db, { ...target, sessionId });
    return session?.repoId === target.repoId.toLowerCase() ? session : null;
  };

  /**
   * A session under this repository's path that the member may read: their own, or one another
   * member shared with the Organization; null for anything else, as findSession.
   */
  const findReadableSession = async (
    target: { orgId: string; userId: string; repoId: string },
    sessionId: string,
  ): Promise<StoredSession | null> => {
    if (!isUuid(sessionId)) return null;
    const session = await loadReadableChatSession(db, { ...target, sessionId });
    return session?.repoId === target.repoId.toLowerCase() ? session : null;
  };

  /**
   * Who started each of `sessions`, as `userId` reads them: by name, whether it is the reader,
   * and whether its author has left the Organization since (their shared chats stay).
   */
  const authorsOf = async (
    orgId: string,
    userId: string,
    sessions: readonly StoredSession[],
  ): Promise<(session: StoredSession) => ChatAuthorView> => {
    const found = await describeAuthors(
      db,
      orgId,
      sessions.map((session) => session.userId),
    );
    return (session) => {
      const author = found.get(session.userId);
      return {
        name: author?.name ?? null,
        you: session.userId === userId,
        former: !(author?.member ?? false),
      };
    };
  };

  /**
   * A list route of a repository's sessions, read by `list`: one page of them, newest activity
   * first (`limit`, `cursor`), and what a new chat would pin now. A repository outside the
   * Workspace, a malformed id included, is a 404; a bad page, a 400.
   */
  const sessionListRoute =
    (list: typeof listChatSessions) =>
    async (c: Context<OrgEnv>): Promise<Response> => {
      const target = {
        orgId: c.get("orgId"),
        userId: c.get("userId"),
        repoId: c.req.param("repoId") ?? "",
      };
      const query = sessionListQuery.safeParse(c.req.query());
      if (!query.success) return fail(c, "invalid_query");
      if (!(await isInWorkspace(db, target.orgId, target.repoId))) {
        return fail(c, "not_in_workspace");
      }
      let page: ChatSessionPage;
      try {
        page = await list(db, target, query.data);
      } catch (error) {
        if (error instanceof InvalidCursorError) return fail(c, "invalid_query");
        throw error;
      }
      const { sessions } = page;
      const served = await servedRevisionId(target.orgId, target.repoId);
      const current = served === null ? null : await pinnedRevision(target.orgId, served);
      const authorOf = await authorsOf(target.orgId, target.userId, sessions);

      // Sessions mostly share a few revisions: each is read once.
      const pinned = new Map<string, PinnedRevision>();
      const summaries: ChatSessionSummary[] = [];
      for (const session of sessions) {
        let revision = pinned.get(session.revisionId);
        if (!revision) {
          revision = await pinnedRevision(target.orgId, session.revisionId);
          pinned.set(session.revisionId, revision);
        }
        summaries.push(toSummary(session, revision, served, authorOf(session)));
      }
      const body: ChatSessionList = {
        sessions: summaries,
        current: current && { revisionId: current.revisionId, commitSha: current.commitSha },
        nextCursor: page.nextCursor,
      };
      return c.json(body);
    };

  // This member's sessions on one repository.
  app.get("/api/orgs/:orgId/repos/:repoId/chat/sessions", sessionListRoute(listChatSessions));

  // The sessions other members shared with the Organization on one repository, which every
  // member reads and never asks in.
  app.get("/api/orgs/:orgId/repos/:repoId/chat/shared", sessionListRoute(listSharedChatSessions));

  // Starts a session pinned to what the repository serves now. A visibility
  // check that cannot complete refuses the start rather than pin a wiki whose
  // repository may have turned private.
  app.post("/api/orgs/:orgId/repos/:repoId/chat/sessions", async (c) => {
    const target = {
      orgId: c.get("orgId"),
      userId: c.get("userId"),
      repoId: c.req.param("repoId"),
    };
    if (!isUuid(target.repoId)) return fail(c, "not_in_workspace");
    let result: ChatStartResult;
    try {
      result = await deps.start(target);
    } catch (error) {
      // A failed query is the 500 every route gives; onError logs its reason only.
      if (failedQueryReason(error) !== null) throw error;
      console.error(
        `chat: could not check repository ${target.repoId} for ${target.orgId}:`,
        redactForLog(error),
      );
      return fail(c, "visibility_check_failed");
    }
    if (result.kind !== "started") return fail(c, result.kind);
    const { session } = result;
    const authorOf = await authorsOf(target.orgId, target.userId, [session]);
    const summary = toSummary(
      session,
      await pinnedRevision(target.orgId, session.revisionId),
      await servedRevisionId(target.orgId, target.repoId),
      authorOf(session),
    );
    return c.json(summary, 201);
  });

  // One session the member may read (their own, or one shared with the Organization): its
  // repository, its pinned revision's pages (for the links in its answers) and its messages,
  // oldest first. Another member's unshared session is a 404, as any unknown one.
  app.get("/api/orgs/:orgId/repos/:repoId/chat/sessions/:sessionId", async (c) => {
    const orgId = c.get("orgId");
    const userId = c.get("userId");
    const session = await findReadableSession(
      { orgId, userId, repoId: c.req.param("repoId") },
      c.req.param("sessionId"),
    );
    if (!session) return fail(c, "no_session");
    const pinned = await pinnedRevision(orgId, session.revisionId);
    const served = await servedRevisionId(orgId, session.repoId);
    const grounding = await loadGrounding(
      db,
      { orgId },
      { revisionId: pinned.revisionId, orgId: pinned.orgId },
    );
    const messages = await listChatMessages(db, { orgId, sessionId: session.id });
    const authorOf = await authorsOf(orgId, userId, [session]);
    const detail: ChatSessionDetail = {
      repo: { repoId: session.repoId, fullName: pinned.fullName },
      session: toSummary(session, pinned, served, authorOf(session)),
      pages: grounding.pages.map(({ slug, title }) => ({ slug, title })),
      messages: toMessageViews(messages),
    };
    return c.json(detail);
  });

  // Its author shares a session with the Organization, or stops sharing it; anyone else's is a
  // 404, as any unknown one. The body is typed JSON, as every write from the web-app is.
  app.put("/api/orgs/:orgId/repos/:repoId/chat/sessions/:sessionId/sharing", async (c) => {
    const orgId = c.get("orgId");
    const userId = c.get("userId");
    const input = chatSharingInput.safeParse(await c.req.json().catch(() => null));
    if (!input.success) {
      return fail(
        c,
        "invalid_body",
        "Send a JSON object with exactly one field, shared: true or false.",
      );
    }
    const own = await findSession(
      { orgId, userId, repoId: c.req.param("repoId") },
      c.req.param("sessionId"),
    );
    if (!own) return fail(c, "no_session");
    const session = await shareChatSession(
      db,
      { orgId, userId, sessionId: own.id, shared: input.data.shared },
      lockAccountMembership,
    );
    if (!session) return fail(c, "no_session");
    const authorOf = await authorsOf(orgId, userId, [session]);
    return c.json(
      toSummary(
        session,
        await pinnedRevision(orgId, session.revisionId),
        await servedRevisionId(orgId, session.repoId),
        authorOf(session),
      ),
    );
  });

  // Asks a question. The browser sends only its text: the server owns the
  // history. The answer streams back as an AI SDK UI message stream, passed
  // through exactly as the answerer built it (status, headers and body).
  app.post("/api/orgs/:orgId/repos/:repoId/chat/sessions/:sessionId/messages", async (c) => {
    const session = await findSession(
      { orgId: c.get("orgId"), userId: c.get("userId"), repoId: c.req.param("repoId") },
      c.req.param("sessionId"),
    );
    if (!session) return fail(c, "no_session");
    const question = chatQuestion.safeParse(await c.req.json().catch(() => null));
    if (!question.success) return fail(c, "invalid_body");

    // The request's signal: a member who stops the answer or leaves the page
    // aborts the model call, which saves its tokens.
    const outcome = await deps.answer({
      session,
      question: question.data.text,
      signal: c.req.raw.signal,
    });
    switch (outcome.kind) {
      case "stream":
        return outcome.response;
      case "session_closed":
        return fail(c, "session_closed");
      case "busy":
        return fail(c, "answer_in_progress");
      case "quota_exceeded":
        return c.json(quotaExceeded(outcome.limit), 429);
      case "question_budget_spent":
        return fail(c, "question_budget_spent");
    }
  });

  return app;
}
