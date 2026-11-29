import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withOrgContext, type Db, type DbTx } from "../src/db/client.js";
import { chatMessages, chatSessions, repos, wikiRevisions } from "../src/db/schema.js";
import type { TokenUsage } from "../src/llm/usage.js";
import { resetTestDb, seedOrganizations, seedUser, setupTestDb } from "./helpers/test-db.js";

// The chat tables' columns, the org_id mirror between a message and its session, and the
// indexes the chat queries use, exercised as app_user under RLS.

/** Owns the session the mirror tests aim at. */
const ORG_A = "org_chat_schema_a";
/** Another tenant: its context cannot see ORG_A's session, and its messages cannot join it. */
const ORG_B = "org_chat_schema_b";
const USER_A = "user_chat_schema_a";
const USER_B = "user_chat_schema_b";

let db: Db;
let close: () => Promise<void>;
let repoId: string;
let revisionId: string;
/** ORG_A's session, started by USER_A; no test stores a message in it. */
let sessionId: string;

/** A message body for the rows these tests write. */
function partsOf(text: string): unknown {
  return [{ type: "text", text }];
}

/** A new session of `userId` in `orgId`, given only what a new session is given. */
async function startSession(orgId: string, userId: string): Promise<string> {
  const [row] = await withOrgContext(db, orgId, (tx) =>
    tx
      .insert(chatSessions)
      .values({ orgId, userId, repoId, revisionId })
      .returning({ id: chatSessions.id }),
  );
  return row!.id;
}

/** One session, as `orgId`'s context reads it; undefined when that context cannot. */
async function readSession(orgId: string, id: string) {
  const rows = await withOrgContext(db, orgId, (tx) =>
    tx.select().from(chatSessions).where(eq(chatSessions.id, id)),
  );
  return rows[0];
}

/** A session's messages, as `orgId`'s context reads them. */
function readMessages(orgId: string, id: string) {
  return withOrgContext(db, orgId, (tx) =>
    tx.select().from(chatMessages).where(eq(chatMessages.sessionId, id)),
  );
}

/** Thrown after a write that should have been refused, so its transaction rolls back. */
class WriteAccepted extends Error {}

/**
 * Runs `write` in `orgId`'s context and never commits it. Returns the Postgres error that
 * refused it (drizzle keeps that error as its own error's `cause`); a write the database
 * accepts is rolled back and fails the test, so no run leaves a row behind that a later
 * migration's constraint would refuse.
 */
async function refusedWrite(
  orgId: string,
  write: (tx: DbTx) => Promise<unknown>,
): Promise<postgres.PostgresError> {
  try {
    await withOrgContext(db, orgId, async (tx) => {
      await write(tx);
      throw new WriteAccepted();
    });
  } catch (error) {
    if (error instanceof Error && error.cause instanceof postgres.PostgresError) return error.cause;
    if (!(error instanceof WriteAccepted)) throw error;
  }
  throw new Error("expected the write to be refused, but the database accepted it");
}

beforeAll(async () => {
  ({ db, close } = setupTestDb());
  await resetTestDb();
  await seedOrganizations([ORG_A, ORG_B]);
  await seedUser(USER_A, [ORG_A]);
  await seedUser(USER_B, [ORG_B]);
  // repos is global (no RLS): seeded without an org context.
  const [repo] = await db
    .insert(repos)
    .values({
      githubId: `chat-${randomUUID()}`,
      fullName: "acme/widgets",
      visibility: "public",
      defaultBranch: "main",
    })
    .returning({ id: repos.id });
  repoId = repo!.id;
  // A public revision, written from the explicit platform context (writes to the shared
  // tables fail closed without one).
  const [revision] = await withOrgContext(db, null, (tx) =>
    tx
      .insert(wikiRevisions)
      .values({ repoId, orgId: null, commitSha: "a".repeat(40), generatorVersion: "test" })
      .returning({ id: wikiRevisions.id }),
  );
  revisionId = revision!.id;
  sessionId = await startSession(ORG_A, USER_A);
});

afterAll(async () => {
  await close();
});

describe("chat_sessions", () => {
  it("starts a session with no title, last active when it was created", async () => {
    const row = await readSession(ORG_A, await startSession(ORG_A, USER_A));
    expect(row?.title).toBeNull();
    // Both columns default to now(): the start of the inserting transaction.
    expect(row?.lastMessageAt).toBeInstanceOf(Date);
    expect(row?.lastMessageAt).toEqual(row?.createdAt);
  });

  it("stores a title and a later last activity", async () => {
    const id = await startSession(ORG_A, USER_A);
    const title = "How does a request find its handler?";
    const lastMessageAt = new Date("2026-11-13T10:00:00.000Z");
    await withOrgContext(db, ORG_A, (tx) =>
      tx.update(chatSessions).set({ title, lastMessageAt }).where(eq(chatSessions.id, id)),
    );
    expect(await readSession(ORG_A, id)).toMatchObject({ title, lastMessageAt });
  });

  it("has the unique (id, org_id) that a message's foreign key references", async () => {
    const rows = await db.execute<{ conname: string; definition: string }>(sql`
      SELECT conname, pg_get_constraintdef(oid) AS definition
      FROM pg_constraint
      WHERE conrelid = 'public.chat_sessions'::regclass AND contype = 'u'
    `);
    expect(rows.map(({ conname, definition }) => ({ conname, definition }))).toEqual([
      { conname: "chat_sessions_id_org_uq", definition: "UNIQUE (id, org_id)" },
    ]);
  });
});

describe("chat_messages", () => {
  it("refuses a message whose org_id is not its session's, in any org context", async () => {
    // ORG_B's context cannot see ORG_A's session, and RLS admits the row, which carries
    // ORG_B. A foreign key check reads chat_sessions past RLS: it finds the session under
    // ORG_A, not ORG_B, so the row is refused.
    expect(await readSession(ORG_B, sessionId)).toBeUndefined();
    const error = await refusedWrite(ORG_B, (tx) =>
      tx
        .insert(chatMessages)
        .values({ sessionId, orgId: ORG_B, role: "user", parts: partsOf("Who wrote this?") }),
    );
    expect(error.code).toBe("23503"); // foreign_key_violation
    expect(error.constraint_name).toBe("chat_messages_session_org_fk");
    expect(await readMessages(ORG_B, sessionId)).toEqual([]);
    expect(await readMessages(ORG_A, sessionId)).toEqual([]);
  });

  it("refuses a message whose session does not exist", async () => {
    const error = await refusedWrite(ORG_A, (tx) =>
      tx.insert(chatMessages).values({
        sessionId: randomUUID(),
        orgId: ORG_A,
        role: "user",
        parts: partsOf("Anyone there?"),
      }),
    );
    expect(error.code).toBe("23503");
    expect(error.constraint_name).toBe("chat_messages_session_org_fk");
  });

  it("keeps an answer's metadata, token usage and model, and none on a question", async () => {
    const id = await startSession(ORG_A, USER_A);
    const metadata = {
      outcome: "answered",
      mode: "source",
      citations: [{ path: "src/router.ts", startLine: 12, endLine: 40 }],
      wikiPages: [{ slug: "request-routing", title: "Request routing" }],
      notice: null,
    };
    const tokenUsage: TokenUsage = {
      inputTokens: 5123,
      outputTokens: 412,
      totalTokens: 5535,
      cacheReadTokens: 0,
      reasoningTokens: 0,
    };
    const modelUsed = "openrouter:qwen/qwen3-235b-a22b-2507";
    await withOrgContext(db, ORG_A, async (tx) => {
      await tx
        .insert(chatMessages)
        .values({ sessionId: id, orgId: ORG_A, role: "user", parts: partsOf("How?") });
      await tx.insert(chatMessages).values({
        sessionId: id,
        orgId: ORG_A,
        role: "assistant",
        parts: partsOf("Through the router."),
        metadata,
        tokenUsage,
        modelUsed,
      });
    });

    const rows = await readMessages(ORG_A, id);
    const byRole = new Map(rows.map((row) => [row.role, row]));
    expect(byRole.get("user")).toMatchObject({ metadata: null, tokenUsage: null, modelUsed: null });
    expect(byRole.get("assistant")).toMatchObject({ metadata, tokenUsage, modelUsed });

    // Stored as jsonb objects, not JSON strings, so SQL can read inside them.
    const [fields] = await withOrgContext(db, ORG_A, (tx) =>
      tx
        .select({
          outcome: sql<string | null>`${chatMessages.metadata} ->> 'outcome'`,
          inputTokens: sql<string | null>`${chatMessages.tokenUsage} ->> 'inputTokens'`,
        })
        .from(chatMessages)
        .where(and(eq(chatMessages.sessionId, id), eq(chatMessages.role, "assistant"))),
    );
    expect(fields).toEqual({ outcome: "answered", inputTokens: "5123" });
  });

  it("references its session only through (session_id, org_id)", async () => {
    const rows = await db.execute<{ conname: string; definition: string }>(sql`
      SELECT conname, pg_get_constraintdef(oid) AS definition
      FROM pg_constraint
      WHERE conrelid = 'public.chat_messages'::regclass AND contype = 'f'
      ORDER BY conname
    `);
    expect(rows.map((row) => row.conname)).toEqual([
      "chat_messages_org_id_organization_id_fk",
      "chat_messages_session_org_fk",
    ]);
    expect(rows[1]?.definition).toMatch(
      /^FOREIGN KEY \(session_id, org_id\) REFERENCES (public\.)?chat_sessions\(id, org_id\)$/,
    );
  });
});

describe("chat catalog", () => {
  it("adds the session and answer columns with their types and defaults", async () => {
    const rows = await db.execute<{
      table_name: string;
      column_name: string;
      data_type: string;
      is_nullable: string;
      column_default: string | null;
    }>(sql`
      SELECT table_name, column_name, data_type, is_nullable, column_default
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name IN ('chat_sessions', 'chat_messages')
        AND column_name IN ('title', 'last_message_at', 'metadata', 'token_usage', 'model_used')
      ORDER BY table_name, column_name
    `);
    expect(rows.map((row) => ({ ...row }))).toEqual([
      {
        table_name: "chat_messages",
        column_name: "metadata",
        data_type: "jsonb",
        is_nullable: "YES",
        column_default: null,
      },
      {
        table_name: "chat_messages",
        column_name: "model_used",
        data_type: "text",
        is_nullable: "YES",
        column_default: null,
      },
      {
        table_name: "chat_messages",
        column_name: "token_usage",
        data_type: "jsonb",
        is_nullable: "YES",
        column_default: null,
      },
      {
        table_name: "chat_sessions",
        column_name: "last_message_at",
        data_type: "timestamp with time zone",
        is_nullable: "NO",
        column_default: "now()",
      },
      {
        table_name: "chat_sessions",
        column_name: "title",
        data_type: "text",
        is_nullable: "YES",
        column_default: null,
      },
    ]);
  });

  it("has the member's sessions index and the Guardrail's questions-only index", async () => {
    const rows = await db.execute<{ indexname: string; indexdef: string }>(sql`
      SELECT indexname, indexdef
      FROM pg_indexes
      WHERE schemaname = 'public'
        AND indexname IN ('chat_messages_org_questions_idx', 'chat_sessions_member_repo_idx')
      ORDER BY indexname
    `);
    expect(rows.map(({ indexname, indexdef }) => ({ indexname, indexdef }))).toEqual([
      {
        indexname: "chat_messages_org_questions_idx",
        indexdef:
          "CREATE INDEX chat_messages_org_questions_idx ON public.chat_messages " +
          "USING btree (org_id, created_at) WHERE (role = 'user'::text)",
      },
      {
        indexname: "chat_sessions_member_repo_idx",
        indexdef:
          "CREATE INDEX chat_sessions_member_repo_idx ON public.chat_sessions " +
          "USING btree (org_id, user_id, repo_id, last_message_at)",
      },
    ]);
  });
});
