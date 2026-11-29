import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { asc, eq, sql } from "drizzle-orm";
import {
  CHAT_SESSION_LIST_MAX,
  CHAT_SESSION_TITLE_MAX_CHARS,
  chatTitle,
  type ChatAnswerMetadata,
} from "@clavis/shared";
import { createDb, withOrgContext, type Db } from "../src/db/client.js";
import { InvalidCursorError } from "../src/db/cursor.js";
import { lockAccountMembership } from "../src/auth/organizations.js";
import { member } from "../src/db/auth-schema.js";
import { chatMessages, chatSessions } from "../src/db/schema.js";
import type { TokenUsage } from "../src/llm/usage.js";
import {
  addQuestion,
  countRecentQuestions,
  createChatSession,
  listChatMessages,
  listChatSessions,
  listSharedChatSessions,
  loadChatSession,
  loadReadableChatSession,
  shareChatSession,
  saveAnswer,
  type ChatTarget,
  type StoredSession,
} from "../src/qa/sessions.js";
import { resetTestDb, seedOrganizations, seedUser, setupTestDb } from "./helpers/test-db.js";
import { insertRepo, publishWiki } from "./helpers/wiki-fixture.js";

/** The Organization under test. */
const ORG_A = "org_chat_sessions_a";
/** Another tenant. Its Chat Sessions here name USER too, so only the Organization scope keeps them out of ORG_A's context. */
const ORG_B = "org_chat_sessions_b";
const USER = "user_chat_sessions";
/** Another member of ORG_A: their sessions are theirs alone. */
const OTHER_USER = "user_chat_sessions_other";
const HOUR_MS = 60 * 60 * 1000;

/** An answer that read the code and finished: the one shape with no notice. */
const ANSWERED: ChatAnswerMetadata = {
  outcome: "answered",
  mode: "source",
  citations: [{ path: "src/clone/repo-cache.ts", startLine: 12, endLine: 40 }],
  wikiPages: [{ slug: "overview", title: "Overview" }],
  notice: null,
};

const USAGE: TokenUsage = {
  inputTokens: 1_200,
  outputTokens: 80,
  totalTokens: 1_280,
  cacheReadTokens: 0,
  reasoningTokens: 0,
};

const MODEL = "openrouter:test/model";

let db: Db;
let close: () => Promise<void>;
/** The migrations owner: empties the chat tables between tests, bypassing RLS. */
let owner: Db;
let closeOwner: () => Promise<void>;
let repoId: string;
let revisionId: string;
let otherRepoId: string;
let otherRevisionId: string;

function newSession(
  overrides: Partial<ChatTarget & { revisionId: string }> = {},
): Promise<StoredSession> {
  return createChatSession(db, { orgId: ORG_A, userId: USER, repoId, revisionId, ...overrides });
}

function load(session: StoredSession): Promise<StoredSession | null> {
  return loadChatSession(db, {
    orgId: session.orgId,
    userId: session.userId,
    sessionId: session.id,
  });
}

/** Asks a question well under any limit; returns the stored message's id. */
async function ask(session: StoredSession, text: string): Promise<string> {
  const result = await addQuestion(db, {
    orgId: session.orgId,
    sessionId: session.id,
    text,
    limit: 1_000,
  });
  if (result.kind !== "added") throw new Error("question refused by the chat Guardrail");
  return result.messageId;
}

/**
 * A message written straight into the table in the session's org context, as
 * another writer could: at a chosen time, or with metadata saveAnswer refuses.
 */
async function insertMessage(
  session: StoredSession,
  row: { role: "user" | "assistant"; text?: string; metadata?: unknown; createdAt?: Date },
): Promise<string> {
  const [message] = await withOrgContext(db, session.orgId, (tx) =>
    tx
      .insert(chatMessages)
      .values({
        sessionId: session.id,
        orgId: session.orgId,
        role: row.role,
        parts: [{ type: "text", text: row.text ?? "stored directly" }],
        metadata: row.metadata ?? null,
        ...(row.createdAt ? { createdAt: row.createdAt } : {}),
      })
      .returning({ id: chatMessages.id }),
  );
  return message!.id;
}

/** Moves a session's last activity an hour back, so a bump shows even to the millisecond. */
async function backdate(session: StoredSession): Promise<Date> {
  const at = new Date(Date.now() - HOUR_MS);
  await withOrgContext(db, session.orgId, (tx) =>
    tx.update(chatSessions).set({ lastMessageAt: at }).where(eq(chatSessions.id, session.id)),
  );
  return at;
}

beforeAll(async () => {
  ({ db, close } = setupTestDb());
  ({ db: owner, close: closeOwner } = createDb(process.env.DATABASE_URL_TEST_MIGRATIONS!));
  await resetTestDb();
  await seedOrganizations([ORG_A, ORG_B]);
  await seedUser(USER, [ORG_A]);
  await seedUser(OTHER_USER, [ORG_A]);
  repoId = await insertRepo(db, {
    fullName: "acme/chat",
    visibility: "public",
    orgs: [ORG_A, ORG_B],
  });
  revisionId = await publishWiki(db, { repoId, orgId: null });
  otherRepoId = await insertRepo(db, {
    fullName: "acme/other",
    visibility: "public",
    orgs: [ORG_A],
  });
  otherRevisionId = await publishWiki(db, { repoId: otherRepoId, orgId: null });
});

afterAll(async () => {
  await closeOwner();
  await close();
});

beforeEach(async () => {
  await owner.execute(sql`TRUNCATE chat_messages, chat_sessions`);
  vi.restoreAllMocks();
});

describe("Chat Sessions", () => {
  it("creates a session pinned to a revision, and loads it for its creator only", async () => {
    const session = await newSession();

    expect(session).toEqual({
      id: expect.any(String) as unknown,
      orgId: ORG_A,
      userId: USER,
      repoId,
      revisionId,
      title: null,
      createdAt: expect.any(Date) as unknown,
      lastMessageAt: expect.any(Date) as unknown,
      sharedAt: null,
    });
    expect(await load(session)).toEqual(session);
    // Another member of the same Organization: the session is not theirs.
    expect(
      await loadChatSession(db, { orgId: ORG_A, userId: OTHER_USER, sessionId: session.id }),
    ).toBeNull();
    // The same member, in another Organization's context.
    expect(
      await loadChatSession(db, { orgId: ORG_B, userId: USER, sessionId: session.id }),
    ).toBeNull();
    for (const sessionId of [randomUUID(), "not-a-uuid"]) {
      expect(await loadChatSession(db, { orgId: ORG_A, userId: USER, sessionId })).toBeNull();
    }
  });

  it("lists this member's sessions on this repository only, newest activity first", async () => {
    const first = await newSession();
    const second = await newSession();
    const third = await newSession();
    await newSession({ userId: OTHER_USER });
    await newSession({ repoId: otherRepoId, revisionId: otherRevisionId });
    await newSession({ orgId: ORG_B });
    // A question makes the oldest session the most recently active.
    await ask(first, "What changed?");

    const listed = await listChatSessions(db, { orgId: ORG_A, userId: USER, repoId });

    expect(listed.sessions.map((session) => session.id)).toEqual([first.id, third.id, second.id]);
    expect(listed.sessions[0]?.title).toBe("What changed?");
    expect(listed.nextCursor).toBeNull();
    expect(
      await listChatSessions(db, { orgId: ORG_A, userId: USER, repoId: "not-a-uuid" }),
    ).toEqual({ sessions: [], nextCursor: null });
  });

  it("lists CHAT_SESSION_LIST_MAX sessions a page by default, then the rest after the cursor", async () => {
    const newestFirst = (await insertSessions(CHAT_SESSION_LIST_MAX + 1)).reverse();
    const target = { orgId: ORG_A, userId: USER, repoId };

    const first = await listChatSessions(db, target);
    expect(first.sessions.map((session) => session.id)).toEqual(
      newestFirst.slice(0, CHAT_SESSION_LIST_MAX),
    );
    expect(first.nextCursor).not.toBeNull();

    const rest = await listChatSessions(db, target, { cursor: first.nextCursor });
    expect(rest.sessions.map((session) => session.id)).toEqual(
      newestFirst.slice(CHAT_SESSION_LIST_MAX),
    );
    expect(rest.nextCursor).toBeNull();
  });

  it("pages by `limit`, and keeps sessions that share an activity time apart by their id", async () => {
    // Five sessions last active at the same instant: their id orders them, highest first.
    const ids = await insertSessions(5, () => new Date("2026-11-20T10:00:00.123Z"));
    const target = { orgId: ORG_A, userId: USER, repoId };

    const pages: string[][] = [];
    let cursor: string | null = null;
    do {
      const page = await listChatSessions(db, target, { limit: 2, cursor });
      pages.push(page.sessions.map((session) => session.id));
      cursor = page.nextCursor;
    } while (cursor !== null);

    expect(pages.map((page) => page.length)).toEqual([2, 2, 1]);
    expect(pages.flat()).toEqual([...ids].sort().reverse());
  });

  it("gives no next page when the last page is exactly full", async () => {
    await insertSessions(4);
    const target = { orgId: ORG_A, userId: USER, repoId };

    const first = await listChatSessions(db, target, { limit: 2 });
    expect(first.sessions).toHaveLength(2);
    expect(first.nextCursor).not.toBeNull();

    const second = await listChatSessions(db, target, { limit: 2, cursor: first.nextCursor });
    expect(second.sessions).toHaveLength(2);
    expect(second.nextCursor).toBeNull();
  });

  it("refuses a limit out of range and a malformed cursor", async () => {
    const target = { orgId: ORG_A, userId: USER, repoId };
    for (const limit of [0, CHAT_SESSION_LIST_MAX + 1, 2.5]) {
      await expect(listChatSessions(db, target, { limit })).rejects.toThrow(RangeError);
    }
    for (const cursor of ["not-a-cursor", Buffer.from("x|y").toString("base64url")]) {
      await expect(listChatSessions(db, target, { cursor })).rejects.toThrow(InvalidCursorError);
    }
  });
});

/**
 * `count` sessions of USER on `repoId`, stored with their activity times: a minute apart, the
 * first the least recently active, unless `activeAt` says when each was. Their ids, oldest
 * activity first.
 */
async function insertSessions(
  count: number,
  activeAt = (index: number) => new Date(Date.now() - 2 * HOUR_MS + index * 60_000),
): Promise<string[]> {
  return withOrgContext(db, ORG_A, async (tx) => {
    const rows = await tx
      .insert(chatSessions)
      .values(
        Array.from({ length: count }, (_, index) => ({
          orgId: ORG_A,
          userId: USER,
          repoId,
          revisionId,
          lastMessageAt: activeAt(index),
        })),
      )
      .returning({ id: chatSessions.id, lastMessageAt: chatSessions.lastMessageAt });
    return rows
      .sort((a, b) => a.lastMessageAt.getTime() - b.lastMessageAt.getTime())
      .map((row) => row.id);
  });
}

describe("questions and answers", () => {
  it("stores a question, titles the session from its first question only, and bumps its activity", async () => {
    const session = await newSession();
    const before = await backdate(session);

    const firstId = await ask(session, "  How does the repo cache\nevict checkouts?  ");

    const titled = await load(session);
    expect(titled?.title).toBe("How does the repo cache evict checkouts?");
    expect(titled!.lastMessageAt.getTime()).toBeGreaterThan(before.getTime());

    const secondId = await ask(session, "And when does the sweep run?");

    expect((await load(session))?.title).toBe("How does the repo cache evict checkouts?");
    expect(await listChatMessages(db, { orgId: ORG_A, sessionId: session.id })).toEqual([
      {
        id: firstId,
        role: "user",
        text: "  How does the repo cache\nevict checkouts?  ",
        metadata: null,
        createdAt: expect.any(Date) as unknown,
      },
      {
        id: secondId,
        role: "user",
        text: "And when does the sweep run?",
        metadata: null,
        createdAt: expect.any(Date) as unknown,
      },
    ]);

    // A long first question titles the session with CHAT_SESSION_TITLE_MAX_CHARS characters.
    const long = await newSession();
    await ask(long, "why ".repeat(100));
    expect((await load(long))?.title).toBe(chatTitle("why ".repeat(100)));
    expect((await load(long))?.title).toHaveLength(CHAT_SESSION_TITLE_MAX_CHARS);
  });

  it("saves an answer with its metadata, token usage, model and payer, and bumps the session's activity", async () => {
    const session = await newSession();
    await ask(session, "How are checkouts evicted?");
    const before = await backdate(session);

    const answerId = await saveAnswer(db, {
      orgId: ORG_A,
      sessionId: session.id,
      text: "The least recently used checkout goes first.",
      metadata: ANSWERED,
      usage: USAGE,
      modelUsed: MODEL,
      keySource: "platform",
    });

    const messages = await listChatMessages(db, { orgId: ORG_A, sessionId: session.id });
    expect(messages.map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(messages[1]).toEqual({
      id: answerId,
      role: "assistant",
      text: "The least recently used checkout goes first.",
      metadata: ANSWERED,
      createdAt: expect.any(Date) as unknown,
    });
    const rows = await withOrgContext(db, ORG_A, (tx) =>
      tx
        .select({
          role: chatMessages.role,
          parts: chatMessages.parts,
          metadata: chatMessages.metadata,
          tokenUsage: chatMessages.tokenUsage,
          modelUsed: chatMessages.modelUsed,
          keySource: chatMessages.keySource,
        })
        .from(chatMessages)
        .where(eq(chatMessages.sessionId, session.id))
        .orderBy(asc(chatMessages.createdAt)),
    );
    // What the rows hold: a text part each; usage, model and payer on the answer only.
    expect(rows).toEqual([
      {
        role: "user",
        parts: [{ type: "text", text: "How are checkouts evicted?" }],
        metadata: null,
        tokenUsage: null,
        modelUsed: null,
        keySource: null,
      },
      {
        role: "assistant",
        parts: [{ type: "text", text: "The least recently used checkout goes first." }],
        metadata: ANSWERED,
        tokenUsage: USAGE,
        modelUsed: MODEL,
        keySource: "platform",
      },
    ]);
    const after = await load(session);
    expect(after!.lastMessageAt.getTime()).toBeGreaterThan(before.getTime());
    expect(after?.title).toBe("How are checkouts evicted?");
  });

  it("records each answer's own payer, which can change between the answers of one session", async () => {
    const session = await newSession();
    for (const keySource of ["platform", "org", "platform"] as const) {
      await ask(session, `Who pays, ${keySource}?`);
      await saveAnswer(db, {
        orgId: ORG_A,
        sessionId: session.id,
        text: "Whoever the Organization's configuration said.",
        metadata: ANSWERED,
        usage: USAGE,
        modelUsed: MODEL,
        keySource,
      });
    }

    const rows = await withOrgContext(db, ORG_A, (tx) =>
      tx
        .select({ role: chatMessages.role, keySource: chatMessages.keySource })
        .from(chatMessages)
        .where(eq(chatMessages.sessionId, session.id))
        .orderBy(asc(chatMessages.createdAt)),
    );
    expect(rows.filter((row) => row.role === "assistant").map((row) => row.keySource)).toEqual([
      "platform",
      "org",
      "platform",
    ]);
    expect(rows.filter((row) => row.role === "user").map((row) => row.keySource)).toEqual([
      null,
      null,
      null,
    ]);
  });

  it("keeps what an answer relied on, and refuses a reliedOn outside what it read", async () => {
    const session = await newSession();
    await ask(session, "Which checkout goes first?");
    const relied: ChatAnswerMetadata = {
      ...ANSWERED,
      reliedOn: {
        citations: [{ path: "src/clone/repo-cache.ts", startLine: 20, endLine: 31 }],
        wikiPages: [],
      },
    };
    const unread: ChatAnswerMetadata = {
      ...ANSWERED,
      reliedOn: {
        citations: [{ path: "src/clone/evict.ts", startLine: 1, endLine: 9 }],
        wikiPages: [],
      },
    };

    await expect(
      saveAnswer(db, {
        orgId: ORG_A,
        sessionId: session.id,
        text: "partial",
        metadata: unread,
        usage: USAGE,
        modelUsed: MODEL,
        keySource: "org",
      }),
    ).rejects.toThrow(/relies only on lines it read/);
    await saveAnswer(db, {
      orgId: ORG_A,
      sessionId: session.id,
      text: "The least recently used one.",
      metadata: relied,
      usage: USAGE,
      modelUsed: MODEL,
      keySource: "org",
    });

    const messages = await listChatMessages(db, { orgId: ORG_A, sessionId: session.id });
    expect(messages.map((message) => message.metadata)).toEqual([null, relied]);
  });

  it("refuses answer metadata that breaks the contract, and writes nothing", async () => {
    const session = await newSession();
    // A key the contract does not know, such as what a provider answered.
    const withProviderBody = { ...ANSWERED, providerBody: "upstream said 500" };
    const broken: ChatAnswerMetadata[] = [
      withProviderBody,
      // A notice on an answer that finished from the source.
      { ...ANSWERED, notice: { code: "stopped", message: "You stopped this answer." } },
    ];

    for (const metadata of broken) {
      await expect(
        saveAnswer(db, {
          orgId: ORG_A,
          sessionId: session.id,
          text: "partial",
          metadata,
          usage: USAGE,
          modelUsed: MODEL,
          keySource: "org",
        }),
      ).rejects.toThrow();
    }
    expect(await listChatMessages(db, { orgId: ORG_A, sessionId: session.id })).toEqual([]);
  });

  it("reads back an answer whose stored metadata breaks the contract with metadata null, naming only its id", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const session = await newSession();
    await ask(session, "What is it?");
    const broken = await insertMessage(session, {
      role: "assistant",
      text: "partial",
      metadata: { outcome: "answered", providerBody: "secret upstream body" },
    });

    const messages = await listChatMessages(db, { orgId: ORG_A, sessionId: session.id });

    expect(messages[1]).toEqual({
      id: broken,
      role: "assistant",
      text: "partial",
      metadata: null,
      createdAt: expect.any(Date) as unknown,
    });
    expect(warn).toHaveBeenCalledTimes(1);
    const warned = warn.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(warned).toContain(broken);
    expect(warned).not.toContain("secret");
  });
});

describe("the chat Guardrail", () => {
  it("counts only questions, only this Organization's, only those of the last 24 hours", async () => {
    const session = await newSession();
    const inB = await newSession({ orgId: ORG_B });
    const now = Date.now();
    await insertMessage(session, { role: "user", createdAt: new Date(now - 25 * HOUR_MS) });
    await insertMessage(session, { role: "user", createdAt: new Date(now - 23 * HOUR_MS) });
    await insertMessage(session, {
      role: "assistant",
      metadata: ANSWERED,
      createdAt: new Date(now - HOUR_MS),
    });
    await insertMessage(inB, { role: "user" });
    await ask(session, "And now?");

    expect(await countRecentQuestions(db, ORG_A)).toBe(2);
    expect(await countRecentQuestions(db, ORG_B)).toBe(1);
    // Two hours on, the question asked 23 hours ago has left the window.
    expect(await countRecentQuestions(db, ORG_A, new Date(now + 2 * HOUR_MS))).toBe(1);
  });

  it("refuses a question at the limit without storing anything, and stores it below", async () => {
    const session = await newSession();
    await insertMessage(session, { role: "user" });
    await insertMessage(session, { role: "user" });
    const before = await backdate(session);

    expect(
      await addQuestion(db, { orgId: ORG_A, sessionId: session.id, text: "One more?", limit: 2 }),
    ).toEqual({ kind: "quota_exceeded" });

    expect(await listChatMessages(db, { orgId: ORG_A, sessionId: session.id })).toHaveLength(2);
    expect(await load(session)).toMatchObject({ title: null, lastMessageAt: before });

    expect(
      await addQuestion(db, { orgId: ORG_A, sessionId: session.id, text: "One more?", limit: 3 }),
    ).toEqual({ kind: "added", messageId: expect.any(String) as unknown });
    expect(await countRecentQuestions(db, ORG_A)).toBe(3);
    expect(await load(session)).toMatchObject({ title: "One more?" });
  });
});

describe("sharing a Chat Session with the Organization", () => {
  /** Shares (or stops sharing) a session as `userId`, its author or not. */
  function share(session: StoredSession, shared: boolean, userId = USER) {
    return shareChatSession(
      db,
      { orgId: ORG_A, userId, sessionId: session.id, shared },
      lockAccountMembership,
    );
  }

  it("lets its author share it, keeping when it was first shared, and stop sharing it", async () => {
    const session = await newSession();
    const shared = await share(session, true);
    expect(shared?.sharedAt).toBeInstanceOf(Date);
    expect((await share(session, true))?.sharedAt).toEqual(shared?.sharedAt);
    expect((await share(session, false))?.sharedAt).toBeNull();
  });

  it("is no one else's to share, nor another Organization's", async () => {
    const session = await newSession();
    expect(await share(session, true, OTHER_USER)).toBeNull();
    expect(
      await shareChatSession(
        db,
        { orgId: ORG_B, userId: USER, sessionId: session.id, shared: true },
        lockAccountMembership,
      ),
    ).toBeNull();
    expect((await load(session))?.sharedAt).toBeNull();
  });

  it("waits for a leave in progress, then finds its author gone and shares nothing", async () => {
    const LEAVER = "user_chat_sessions_leaver";
    await seedUser(LEAVER, [ORG_A]);
    const session = await newSession({ userId: LEAVER });
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const holding = new Promise<void>((resolve) => (locked = resolve));
    // A leave: it holds the member row FOR UPDATE, as lockMembers does, until it deletes it.
    const leaving = owner.transaction(async (tx) => {
      await tx.select().from(member).where(eq(member.userId, LEAVER)).for("update");
      locked();
      await released;
      await tx.delete(member).where(eq(member.userId, LEAVER));
    });
    await holding;

    // The lock covers an unshare the same way: both are shareChatSession's one transaction.
    const sharing = share(session, true, LEAVER);
    let settled = false;
    void sharing.then(
      () => (settled = true),
      () => (settled = true),
    );
    try {
      const deadline = Date.now() + 10_000;
      for (;;) {
        const [row] = await owner.execute<{ waiting: number }>(sql`
          SELECT count(*)::int AS waiting FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
            AND query ILIKE '%from "member"%for share%'
        `);
        if ((row?.waiting ?? 0) > 0) break;
        if (Date.now() > deadline) throw new Error("the share did not wait for the member row");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(settled).toBe(false);
    } finally {
      // The leave commits whatever happened above, so a failure reports rather than hangs.
      release();
      await leaving;
    }

    expect(await sharing).toBeNull();
    expect((await load(session))?.sharedAt).toBeNull();
  });

  it("lets the Organization's members read a shared session, and only once it is shared", async () => {
    const session = await newSession();
    const asColleague = { orgId: ORG_A, userId: OTHER_USER, sessionId: session.id };
    expect(await loadReadableChatSession(db, asColleague)).toBeNull();
    // Its author reads it, shared or not.
    expect(
      await loadReadableChatSession(db, { orgId: ORG_A, userId: USER, sessionId: session.id }),
    ).toMatchObject({ id: session.id });

    await share(session, true);
    expect(await loadReadableChatSession(db, asColleague)).toMatchObject({ id: session.id });
    // Still the author's alone to ask in: loadChatSession is the author's own.
    expect(await loadChatSession(db, asColleague)).toBeNull();
    // Another Organization reads it not at all.
    expect(
      await loadReadableChatSession(db, { orgId: ORG_B, userId: USER, sessionId: session.id }),
    ).toBeNull();

    await share(session, false);
    expect(await loadReadableChatSession(db, asColleague)).toBeNull();
  });

  it("lists the sessions others shared on the repository, newest activity first, in pages", async () => {
    const mine = await newSession();
    await share(mine, true);
    await newSession({ userId: OTHER_USER });
    const older = await newSession({ userId: OTHER_USER });
    const newer = await newSession({ userId: OTHER_USER });
    const elsewhere = await newSession({
      userId: OTHER_USER,
      repoId: otherRepoId,
      revisionId: otherRevisionId,
    });
    for (const session of [older, newer, elsewhere]) await share(session, true, OTHER_USER);
    await backdate(older);

    const target = { orgId: ORG_A, userId: USER, repoId };
    const first = await listSharedChatSessions(db, target, { limit: 1 });
    expect(first.sessions.map((session) => session.id)).toEqual([newer.id]);
    const second = await listSharedChatSessions(db, target, { limit: 1, cursor: first.nextCursor });
    expect(second.sessions.map((session) => session.id)).toEqual([older.id]);
    expect(second.nextCursor).toBeNull();
    // The author's own shared session is in their own list, not this one.
    const asColleague = await listSharedChatSessions(db, { ...target, userId: OTHER_USER });
    expect(asColleague.sessions.map((session) => session.id)).toEqual([mine.id]);
  });
});
