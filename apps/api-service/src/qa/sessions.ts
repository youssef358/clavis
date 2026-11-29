import {
  CHAT_SESSION_LIST_MAX,
  chatAnswerMetadata,
  chatTitle,
  type ChatAnswerMetadata,
} from "@clavis/shared";
import { and, asc, count, desc, eq, gt, isNotNull, ne, or, sql, type SQL } from "drizzle-orm";
import { withOrgContext, type Db, type DbTx } from "../db/client.js";
import { decodeCursor, encodeCursor, exactUtc, olderThan } from "../db/cursor.js";
import { chatMessages, chatSessions } from "../db/schema.js";
import { isUuid } from "../db/uuid.js";
import type { KeySource } from "../llm/models.js";
import type { TokenUsage } from "../llm/usage.js";

/** A member, in one Organization, chatting about one repository of its Workspace. */
export interface ChatTarget {
  orgId: string;
  userId: string;
  repoId: string;
}

/** A Chat Session as stored: pinned for its whole life to the Wiki Revision it started on. */
export interface StoredSession {
  id: string;
  orgId: string;
  userId: string;
  repoId: string;
  revisionId: string;
  /** The first question on one line (chatTitle); null until a question is stored. */
  title: string | null;
  createdAt: Date;
  lastMessageAt: Date;
  /**
   * When its author shared it with the Organization, whose members may then read it; null while
   * it is private to its author.
   */
  sharedAt: Date | null;
}

export interface StoredMessage {
  id: string;
  role: "user" | "assistant";
  /** The message's text parts, concatenated. */
  text: string;
  /**
   * An answer's metadata. Null on a question, and on an answer whose stored
   * metadata breaks the contract: the answer agent leaves such an answer out of
   * the history it sends the model.
   */
  metadata: ChatAnswerMetadata | null;
  createdAt: Date;
}

/** The chat Guardrail counts questions over a rolling window this long. */
const QUESTION_WINDOW_MS = 24 * 60 * 60 * 1000;

const sessionColumns = {
  id: chatSessions.id,
  orgId: chatSessions.orgId,
  userId: chatSessions.userId,
  repoId: chatSessions.repoId,
  revisionId: chatSessions.revisionId,
  title: chatSessions.title,
  createdAt: chatSessions.createdAt,
  lastMessageAt: chatSessions.lastMessageAt,
  sharedAt: chatSessions.sharedAt,
};

/** A message's stored parts: one text part, as the AI SDK's UI messages carry text. */
function textParts(text: string): Array<{ type: "text"; text: string }> {
  return [{ type: "text", text }];
}

function isTextPart(part: unknown): part is { type: "text"; text: string } {
  return (
    typeof part === "object" &&
    part !== null &&
    "type" in part &&
    part.type === "text" &&
    "text" in part &&
    typeof part.text === "string"
  );
}

/** The text of a message's stored parts: its text parts, concatenated. */
function textOf(parts: unknown): string {
  if (!Array.isArray(parts)) return "";
  return (parts as unknown[]).map((part) => (isTextPart(part) ? part.text : "")).join("");
}

type MessageRow = {
  id: string;
  role: "user" | "assistant";
  parts: unknown;
  metadata: unknown;
  createdAt: Date;
};

/**
 * An answer's metadata as the shared contract reads it, or null. saveAnswer
 * checks it before it writes, so a row that fails comes from another writer
 * (a newer chat service, a hand-made row); the message is kept with null
 * metadata rather than failing the whole session. The warning names the row
 * id only: the metadata of a malformed row could hold anything.
 */
function answerMetadataOf(row: MessageRow): ChatAnswerMetadata | null {
  const parsed = chatAnswerMetadata.safeParse(row.metadata);
  if (parsed.success) return parsed.data;
  console.warn(`chat message ${row.id}: metadata skipped, it does not match the answer contract`);
  return null;
}

function toStoredMessage(row: MessageRow): StoredMessage {
  return {
    id: row.id,
    role: row.role,
    text: textOf(row.parts),
    metadata: row.role === "assistant" ? answerMetadataOf(row) : null,
    createdAt: row.createdAt,
  };
}

/**
 * Only questions. A literal, not a parameter: a generic plan, which a prepared
 * statement switches to after a few runs, can then still prove this predicate
 * implies the partial index chat_messages_org_questions_idx's.
 */
function isQuestion(): SQL {
  return sql`${chatMessages.role} = 'user'`;
}

/**
 * The Organization's questions created after `now` minus 24 hours. Only the
 * lower bound is applied, as countRecentRuns does: `created_at` comes from the
 * database clock, and an upper bound at the caller's `now` would let a little
 * clock skew hide a question that was just asked.
 */
async function countQuestions(tx: DbTx, orgId: string, now: Date): Promise<number> {
  const since = new Date(now.getTime() - QUESTION_WINDOW_MS);
  const rows = await tx
    .select({ questions: count() })
    .from(chatMessages)
    .where(and(eq(chatMessages.orgId, orgId), isQuestion(), gt(chatMessages.createdAt, since)));
  return rows[0]?.questions ?? 0;
}

/** A new Chat Session of the member, pinned to `revisionId`; untitled until its first question. */
export async function createChatSession(
  db: Db,
  target: ChatTarget & { revisionId: string },
): Promise<StoredSession> {
  const rows = await withOrgContext(db, target.orgId, (tx) =>
    tx
      .insert(chatSessions)
      .values({
        orgId: target.orgId,
        userId: target.userId,
        repoId: target.repoId,
        revisionId: target.revisionId,
      })
      .returning(sessionColumns),
  );
  const session = rows[0];
  if (!session) throw new Error(`no Chat Session was stored for repository ${target.repoId}`);
  return session;
}

/** One page of a member's sessions on a repository, and where the next one starts. */
export interface ChatSessionPage {
  sessions: StoredSession[];
  /** The next page's cursor; null on the last page. */
  nextCursor: string | null;
}

/**
 * This member's sessions on one repository, newest activity first by
 * (last_message_at, id): at most `limit` (1 to CHAT_SESSION_LIST_MAX, which is
 * the default), after `cursor`, the previous page's `nextCursor`. A malformed
 * cursor throws InvalidCursorError. The order follows each session's last
 * activity, which a question moves forward, so a walk through the pages begun
 * before a question may miss the session it moved up (it never lists one
 * twice). A session is its author's until shared: RLS gives the Organization, and the query
 * filters `user_id`, as the notifications inbox does.
 */
export async function listChatSessions(
  db: Db,
  target: ChatTarget,
  page: { limit?: number; cursor?: string | null } = {},
): Promise<ChatSessionPage> {
  return readSessionPage(db, target, "own", page);
}

/**
 * The sessions other members shared with the Organization on one repository, newest activity
 * first, paged as listChatSessions is. The member's own shared sessions are in their own list.
 */
export async function listSharedChatSessions(
  db: Db,
  target: ChatTarget,
  page: { limit?: number; cursor?: string | null } = {},
): Promise<ChatSessionPage> {
  return readSessionPage(db, target, "shared", page);
}

/**
 * One page of the sessions on `target`'s repository, newest activity first: the member's own, or
 * the ones other members shared.
 */
async function readSessionPage(
  db: Db,
  target: ChatTarget,
  whose: "own" | "shared",
  page: { limit?: number; cursor?: string | null },
): Promise<ChatSessionPage> {
  const limit = page.limit ?? CHAT_SESSION_LIST_MAX;
  if (!Number.isInteger(limit) || limit < 1 || limit > CHAT_SESSION_LIST_MAX) {
    throw new RangeError(`limit must be 1 to ${CHAT_SESSION_LIST_MAX}, got ${limit}`);
  }
  const after = page.cursor == null ? null : decodeCursor(page.cursor);
  if (!isUuid(target.repoId)) return { sessions: [], nextCursor: null };
  const rows = await withOrgContext(db, target.orgId, (tx) =>
    tx
      .select({ session: sessionColumns, at: exactUtc(chatSessions.lastMessageAt) })
      .from(chatSessions)
      .where(
        and(
          eq(chatSessions.orgId, target.orgId),
          whose === "own"
            ? eq(chatSessions.userId, target.userId)
            : and(isNotNull(chatSessions.sharedAt), ne(chatSessions.userId, target.userId)),
          eq(chatSessions.repoId, target.repoId),
          after ? olderThan(chatSessions.lastMessageAt, chatSessions.id, after) : undefined,
        ),
      )
      .orderBy(desc(chatSessions.lastMessageAt), desc(chatSessions.id))
      // One row more than the page, to know whether there is a next page.
      .limit(limit + 1),
  );
  const kept = rows.slice(0, limit);
  const last = kept.at(-1);
  return {
    sessions: kept.map((row) => row.session),
    nextCursor:
      rows.length > limit && last ? encodeCursor({ at: last.at, id: last.session.id }) : null,
  };
}

/**
 * One of this member's sessions in this Organization; null for another
 * member's, another Organization's (indistinguishably), an unknown id, or one
 * that is not a uuid (Postgres would refuse the cast).
 */
export async function loadChatSession(
  db: Db,
  target: { orgId: string; userId: string; sessionId: string },
): Promise<StoredSession | null> {
  if (!isUuid(target.sessionId)) return null;
  const rows = await withOrgContext(db, target.orgId, (tx) =>
    tx
      .select(sessionColumns)
      .from(chatSessions)
      .where(
        and(
          eq(chatSessions.id, target.sessionId),
          eq(chatSessions.orgId, target.orgId),
          eq(chatSessions.userId, target.userId),
        ),
      )
      .limit(1),
  );
  return rows[0] ?? null;
}

/**
 * A session this member may read: their own, or one another member shared with the
 * Organization. Null for another member's unshared session, another Organization's, an unknown
 * id and a malformed one alike: an admin reads no one's unshared chat.
 */
export async function loadReadableChatSession(
  db: Db,
  target: { orgId: string; userId: string; sessionId: string },
): Promise<StoredSession | null> {
  if (!isUuid(target.sessionId)) return null;
  const rows = await withOrgContext(db, target.orgId, (tx) =>
    tx
      .select(sessionColumns)
      .from(chatSessions)
      .where(
        and(
          eq(chatSessions.id, target.sessionId),
          eq(chatSessions.orgId, target.orgId),
          or(eq(chatSessions.userId, target.userId), isNotNull(chatSessions.sharedAt)),
        ),
      )
      .limit(1),
  );
  return rows[0] ?? null;
}

/**
 * Locks an account's membership of an Organization for the rest of a transaction, false when the
 * account has left it. The auth module provides it (src/qa does not import src/auth).
 */
export type AuthorLock = (tx: DbTx, orgId: string, userId: string) => Promise<boolean>;

/**
 * Shares one of this member's sessions with the Organization, or stops sharing it. Sharing an
 * already shared session keeps when it was first shared. Null for anything but the member's own
 * session, as loadChatSession.
 */
export async function shareChatSession(
  db: Db,
  target: { orgId: string; userId: string; sessionId: string; shared: boolean },
  lockAuthor: AuthorLock,
): Promise<StoredSession | null> {
  if (!isUuid(target.sessionId)) return null;
  const rows = await withOrgContext(db, target.orgId, async (tx) => {
    // A leave or a removal deletes the account's unshared chats under a lock on its member row:
    // holding that row here makes a share or an unshare either finish before it, or find the
    // account gone, so no unshared chat outlives its author's membership.
    if (!(await lockAuthor(tx, target.orgId, target.userId))) return [];
    return tx
      .update(chatSessions)
      .set({
        sharedAt: target.shared ? sql`coalesce(${chatSessions.sharedAt}, now())` : null,
      })
      .where(
        and(
          eq(chatSessions.id, target.sessionId),
          eq(chatSessions.orgId, target.orgId),
          eq(chatSessions.userId, target.userId),
        ),
      )
      .returning(sessionColumns);
  });
  return rows[0] ?? null;
}

/**
 * A session's messages, oldest first. Call it only with a session that
 * loadChatSession or loadReadableChatSession returned: that is where the
 * session is checked to be the member's to read. Messages carry no user id; RLS and the session's
 * (id, org_id) foreign key keep them to the session's Organization.
 *
 * A stored answer whose metadata fails chatAnswerMetadata is returned with
 * metadata null (answerMetadataOf).
 */
export async function listChatMessages(
  db: Db,
  session: { orgId: string; sessionId: string },
): Promise<StoredMessage[]> {
  if (!isUuid(session.sessionId)) return [];
  const rows = await withOrgContext(db, session.orgId, (tx) =>
    tx
      .select({
        id: chatMessages.id,
        role: chatMessages.role,
        parts: chatMessages.parts,
        metadata: chatMessages.metadata,
        createdAt: chatMessages.createdAt,
      })
      .from(chatMessages)
      .where(
        and(eq(chatMessages.sessionId, session.sessionId), eq(chatMessages.orgId, session.orgId)),
      )
      .orderBy(asc(chatMessages.createdAt), asc(chatMessages.id)),
  );
  return rows.map(toStoredMessage);
}

/**
 * How many questions this Organization asked in the 24 hours before `now`,
 * across all its members' Chat Sessions and repositories, public and private
 * alike: the number the chat Guardrail compares with its limit. Answers never
 * count; a question whose answer failed still does.
 */
export async function countRecentQuestions(
  db: Db,
  orgId: string,
  now: Date = new Date(),
): Promise<number> {
  return withOrgContext(db, orgId, (tx) => countQuestions(tx, orgId, now));
}

type AddQuestionResult = { kind: "added"; messageId: string } | { kind: "quota_exceeded" };

/**
 * Stores a question in a session, unless the Organization has already asked
 * `limit` questions in the last 24 hours: then nothing is written. A stored
 * question also titles the session, when it has no title yet (so only the
 * first question does), and moves its last activity to now. Count, insert and
 * update are one transaction.
 *
 * A soft limit, as the Generation quota is: two questions asked at the same
 * moment can both pass the count. The Guardrail is a throttle, not a ledger.
 */
export async function addQuestion(
  db: Db,
  args: { orgId: string; sessionId: string; text: string; limit: number },
): Promise<AddQuestionResult> {
  const title = chatTitle(args.text);
  return withOrgContext(db, args.orgId, async (tx): Promise<AddQuestionResult> => {
    const used = await countQuestions(tx, args.orgId, new Date());
    if (used >= args.limit) return { kind: "quota_exceeded" };

    const [message] = await tx
      .insert(chatMessages)
      .values({
        sessionId: args.sessionId,
        orgId: args.orgId,
        role: "user",
        parts: textParts(args.text),
      })
      .returning({ id: chatMessages.id });
    if (!message) throw new Error(`no question was stored in Chat Session ${args.sessionId}`);
    await tx
      .update(chatSessions)
      .set({
        title: sql`coalesce(${chatSessions.title}, ${title})`,
        lastMessageAt: sql`now()`,
      })
      .where(and(eq(chatSessions.id, args.sessionId), eq(chatSessions.orgId, args.orgId)));
    return { kind: "added", messageId: message.id };
  });
}

/**
 * Stores an answer: its text, its metadata (checked against the shared
 * chatAnswerMetadata first, so a provider's response or any other key the
 * contract does not know is refused before anything is written), the token
 * usage, the model that wrote it and whose key paid for it, which never leave
 * the server. Moves the session's last activity to now. Returns the message id.
 */
export async function saveAnswer(
  db: Db,
  args: {
    orgId: string;
    sessionId: string;
    text: string;
    metadata: ChatAnswerMetadata;
    usage: TokenUsage;
    modelUsed: string;
    keySource: KeySource;
  },
): Promise<string> {
  const metadata = chatAnswerMetadata.parse(args.metadata);
  return withOrgContext(db, args.orgId, async (tx) => {
    const [message] = await tx
      .insert(chatMessages)
      .values({
        sessionId: args.sessionId,
        orgId: args.orgId,
        role: "assistant",
        parts: textParts(args.text),
        metadata,
        tokenUsage: args.usage,
        modelUsed: args.modelUsed,
        keySource: args.keySource,
      })
      .returning({ id: chatMessages.id });
    if (!message) throw new Error(`no answer was stored in Chat Session ${args.sessionId}`);
    await tx
      .update(chatSessions)
      .set({ lastMessageAt: sql`now()` })
      .where(and(eq(chatSessions.id, args.sessionId), eq(chatSessions.orgId, args.orgId)));
    return message.id;
  });
}
