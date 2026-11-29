import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { format } from "node:util";
import {
  chatAnswerMetadata,
  chatStatusData,
  type ChatAnswerMetadata,
  type ChatAnswerOutcome,
  type ChatStatusData,
} from "@clavis/shared";
import {
  APICallError,
  parseJsonEventStream,
  readUIMessageStream,
  uiMessageChunkSchema,
  type LanguageModel,
  type UIMessage,
  type UIMessageChunk,
} from "ai";
import { MockLanguageModelV4, convertArrayToReadableStream } from "ai/test";
import { and, asc, eq } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { RepoCache } from "../src/clone/repo-cache.js";
import type { ChatLimits, PlatformSpendConfig } from "../src/config.js";
import { withOrgContext, type Db, type DbTx } from "../src/db/client.js";
import {
  chatMessages,
  chatSessions,
  repos,
  revisionArtifacts,
  workspaceRepos,
} from "../src/db/schema.js";
import type { GithubClient } from "../src/github/client.js";
import { recordInstallation } from "../src/github/installations.js";
import { createOpenRouterModelFactory, type ModelFactory } from "../src/llm/models.js";
import { saveOrgLlmConfig } from "../src/llm/org-config.js";
import { costMicros, orgQuestionSpentMicros } from "../src/llm/spend.js";
import { ZERO_USAGE } from "../src/llm/usage.js";
import {
  createAnswerer,
  settleAnswer,
  type AnswerDeps,
  type AnswerOutcome,
  type AnswerState,
} from "../src/qa/answer.js";
import { ANSWER_INPUT_JSON_SCHEMA } from "../src/qa/answer-tool.js";
import {
  INCOMPLETE_NOTICE,
  STOPPED_NOTICE,
  TOOL_CALL_TEXT_NOTICE,
  WIKI_ONLY_NOTICES,
} from "../src/qa/notices.js";
import {
  addQuestion,
  createChatSession,
  listChatMessages,
  saveAnswer,
  type StoredSession,
} from "../src/qa/sessions.js";
import { SourceUnavailableError } from "../src/source/resolve.js";
import { quarantinePublicRevisions } from "../src/wiki/store.js";
import type { Outline } from "../src/wiki/types.js";
import {
  answerCallParts,
  answerStep,
  brokenEscapeAnswer,
  endlessResult,
  partsBeforeFinish,
  stallingModel,
  stallingResult,
  streamResult,
  streamedParts,
  streamingModel,
  timedResult,
  toolCallsFinish,
  type StreamedStep,
  type LanguageModelV4StreamOptions,
  type LanguageModelV4StreamPart,
  type LanguageModelV4StreamResult,
} from "./helpers/mock-stream-model.js";
import { openRouterErrorBody, openRouterFetch } from "./helpers/openrouter-fetch.js";
import { resetTestDb, seedOrganizations, seedUser, setupTestDb } from "./helpers/test-db.js";
import { WIKI_SHA, insertRepo, planned, publishWiki, storedPage } from "./helpers/wiki-fixture.js";

/** The Organization most tests chat in. It has an LLM Configuration. */
const ORG_A = "org_answer_a";
/** An Organization with no LLM Configuration. */
const ORG_B = "org_answer_b";
/** An Organization whose chat Guardrail counts only the questions of its own test. */
const ORG_Q = "org_answer_quota";
/** No LLM Configuration; its answers on Clavis's key spent just over its question budget. */
const ORG_SPENT = "org_answer_spent";
/** No LLM Configuration; its answers on Clavis's key spent just under its question budget. */
const ORG_BELOW = "org_answer_below";
/** No LLM Configuration; its answers on Clavis's key spent exactly its question budget. */
const ORG_AT = "org_answer_at";
/** An LLM Configuration; its answers on Clavis's key spent just over its question budget. */
const ORG_OWN_KEY = "org_answer_own_key";
const USER = "user_answer";
const MASTER_KEY = randomBytes(32);
const ORG_KEY = "sk-or-v1-answer-org-secret";
const PLATFORM_KEY = "platform-answer-secret";
const INSTALLATION_TOKEN = "ghs_answer_installation_token";
/** Stands for a provider's response body: it must never reach the stream, a row or a log. */
const BODY_MARKER = "provider-body-marker-7f3a";
/** Stands for a model's reasoning: it must never reach the stream. */
const REASONING_MARKER = "reasoning-marker-2e8d";
const LLMS_MARKER = "llms-marker-5c1e";
const OVERVIEW_MARKER = "overview-marker-9b2d";

const LIMITS: ChatLimits = {
  maxSteps: 4,
  maxPromptTokens: 48_000,
  historyMessages: 12,
  answerTimeoutMs: 30_000,
  checkoutWaitMs: 2_000,
  maxOutputTokens: 8_192,
  maxReadingOutputTokens: 4_096,
  answerStallMs: 30_000,
  maxReadBytes: 72_000,
};

/** What Clavis's key costs and may spend, as the configuration's defaults say. */
const PLATFORM_SPEND: PlatformSpendConfig = {
  price: { inputUsdPerMtok: 0.22, outputUsdPerMtok: 0.88 },
  publicWikisDailyCapMicros: 5_000_000,
  orgPrivateWikisDailyBudgetMicros: 5_000_000,
  orgQuestionsDailyBudgetMicros: 1_000_000,
};

const OUTLINE: Outline = {
  pages: [
    planned("overview", "overview"),
    planned("architecture", "architecture"),
    planned("storage", "topic"),
  ],
};

const INDEX_TS = ["export function answer(): number {", "  return 42;", "}", ""].join("\n");

const READ_INDEX = {
  toolName: "read_file",
  input: { path: "src/index.ts", startLine: 1, endLine: 2 },
};

/** An answer as the browser's useChat builds it from the stream. */
type AnswerMessage = UIMessage<ChatAnswerMetadata, { status: ChatStatusData }>;

let db: Db;
let close: () => Promise<void>;
let base: string;
/** The checkout at the pinned commit, as the repo cache would hand it over. */
let checkout: string;

beforeAll(async () => {
  ({ db, close } = setupTestDb());
  await resetTestDb();
  await seedOrganizations([ORG_A, ORG_B, ORG_Q, ORG_SPENT, ORG_BELOW, ORG_AT, ORG_OWN_KEY]);
  await seedUser(USER, [ORG_A]);
  await saveOrgLlmConfig(db, MASTER_KEY, { orgId: ORG_A, model: "org/model", apiKey: ORG_KEY });
  base = mkdtempSync(join(tmpdir(), "clavis-answer-"));
  checkout = join(base, "checkout");
  mkdirSync(join(checkout, "src"), { recursive: true });
  writeFileSync(join(checkout, "src", "index.ts"), INDEX_TS);
});

afterAll(async () => {
  await close();
  if (base) rmSync(base, { recursive: true, force: true });
});

/**
 * A Chat Session of USER in `orgId` on a new repository with a published wiki: the shared public
 * revision for a public repository, the Organization's own for a private one.
 */
async function sessionOn(wiki: {
  visibility: "public" | "private";
  orgId: string;
}): Promise<{ session: StoredSession; repoId: string; fullName: string }> {
  const fullName = `acme/answer-${randomUUID().slice(0, 8)}`;
  const repoId = await insertRepo(db, {
    fullName,
    visibility: wiki.visibility,
    orgs: [wiki.orgId],
  });
  const revisionId = await publishWiki(db, {
    repoId,
    orgId: wiki.visibility === "public" ? null : wiki.orgId,
    outline: OUTLINE,
    pages: [
      storedPage("overview", 0, `# Overview\n\n${OVERVIEW_MARKER}\n`),
      storedPage("architecture", 1),
      storedPage("storage", 2),
    ],
    llmsTxt: `# ${fullName}\n\n${LLMS_MARKER}\n`,
  });
  const session = await createChatSession(db, {
    orgId: wiki.orgId,
    userId: USER,
    repoId,
    revisionId,
  });
  return { session, repoId, fullName };
}

/** A repo cache that answers every checkout with `ensureCheckout`; the answerer needs no more. */
function cacheThat(ensureCheckout: RepoCache["ensureCheckout"]): RepoCache {
  const unused = () => {
    throw new Error("the answerer only asks the repo cache for checkouts");
  };
  return {
    ensureCheckout,
    readMeta: unused,
    pathFor: unused,
    evict: unused,
    purgeRepo: unused,
    sweep: unused,
    startIdleSweeper: unused,
  };
}

/**
 * The test database, except that every `select … from table` in a transaction throws, as a
 * query does when the connection drops. Everything else reads and writes as usual.
 */
function dbFailingReadsOf(table: PgTable): Db {
  const failingFrom = (query: object): object =>
    new Proxy(query, {
      get(target, property, receiver) {
        const value: unknown = Reflect.get(target, property, receiver);
        if (property !== "from" || typeof value !== "function") return value;
        return (source: unknown, ...rest: unknown[]): unknown => {
          if (source === table) throw new Error("Connection terminated unexpectedly");
          return Reflect.apply(value, target, [source, ...rest]);
        };
      },
    });
  const failingTx = (tx: DbTx): DbTx =>
    new Proxy(tx, {
      get(target, property, receiver) {
        const value: unknown = Reflect.get(target, property, receiver);
        if (property !== "select" || typeof value !== "function") return value;
        return (...args: unknown[]) => failingFrom(Reflect.apply(value, target, args) as object);
      },
    });
  const transaction: Db["transaction"] = (run, config) =>
    db.transaction((tx) => run(failingTx(tx)), config);
  return new Proxy(db, {
    get: (target, property, receiver): unknown =>
      property === "transaction" ? transaction : Reflect.get(target, property, receiver),
  });
}

/** GitHub as seen by an Organization none of whose installations can read the repository. */
const githubSeeingNothing: GithubClient = {
  getRepo: () => Promise.reject(new Error("the answerer never reads public GitHub data")),
  getRepoAsInstallation: () => Promise.resolve(null),
  getUserByLogin: () => Promise.resolve(null),
  getInstallationAccount: () => Promise.resolve(null),
  mintInstallationToken: () => Promise.reject(new Error("no installation can read this")),
};

function depsWith(model: LanguageModel, overrides: Partial<AnswerDeps> = {}): AnswerDeps {
  return {
    db,
    masterKey: MASTER_KEY,
    platform: { provider: "openrouter", model: "platform/model", apiKey: PLATFORM_KEY },
    openRouterModelFactory: () => model,
    bedrockModelFactory: null,
    repoCache: cacheThat(() => Promise.resolve(checkout)),
    github: githubSeeingNothing,
    gitUrlFor: (fullName) => `https://github.com/${fullName}.git`,
    limits: LIMITS,
    questionLimit: 1_000,
    platformSpend: PLATFORM_SPEND,
    ...overrides,
  };
}

function ask(session: StoredSession, question: string, signal = new AbortController().signal) {
  return { session, question, signal };
}

function responseOf(outcome: AnswerOutcome): Response {
  if (outcome.kind !== "stream") throw new Error(`expected a stream, got ${outcome.kind}`);
  return outcome.response;
}

/** The chunks of an SSE body, parsed as useChat's transport parses them. */
async function chunksOf(raw: string): Promise<UIMessageChunk[]> {
  const body = new Response(raw).body;
  if (body === null) return [];
  const reader = parseJsonEventStream({ stream: body, schema: uiMessageChunkSchema }).getReader();
  const chunks: UIMessageChunk[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return chunks;
    if (!value.success) throw value.error;
    chunks.push(value.value);
  }
}

interface ReadAnswer {
  /** The SSE body as sent. */
  raw: string;
  chunks: UIMessageChunk[];
}

async function readAnswer(outcome: AnswerOutcome): Promise<ReadAnswer> {
  const raw = await responseOf(outcome).text();
  return { raw, chunks: await chunksOf(raw) };
}

/** Reads an answer bit by bit, for a test that acts while it streams. */
function readGradually(outcome: AnswerOutcome): {
  until(text: string): Promise<void>;
  rest(): Promise<ReadAnswer>;
} {
  const body = responseOf(outcome).body;
  if (body === null) throw new Error("the answer has no body");
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let raw = "";
  return {
    async until(text) {
      while (!raw.includes(text)) {
        const { done, value } = await reader.read();
        if (done) throw new Error(`the answer ended before "${text}"`);
        raw += decoder.decode(value, { stream: true });
      }
    },
    async rest() {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        raw += decoder.decode(value, { stream: true });
      }
      raw += decoder.decode();
      return { raw, chunks: await chunksOf(raw) };
    },
  };
}

/** The finish part's metadata: there is exactly one finish part. */
function metadataOf(chunks: UIMessageChunk[]): ChatAnswerMetadata {
  const finishes = chunks.flatMap((chunk) => (chunk.type === "finish" ? [chunk] : []));
  expect(finishes).toHaveLength(1);
  return chatAnswerMetadata.parse(finishes[0]?.messageMetadata);
}

function streamedText(chunks: UIMessageChunk[]): string {
  return chunks.map((chunk) => (chunk.type === "text-delta" ? chunk.delta : "")).join("");
}

function statusesOf(chunks: UIMessageChunk[]): Array<{ data: ChatStatusData; transient: boolean }> {
  return chunks.flatMap((chunk) =>
    chunk.type === "data-status" && "data" in chunk
      ? [{ data: chatStatusData.parse(chunk.data), transient: chunk.transient === true }]
      : [],
  );
}

/** The message useChat ends with, read from the chunks. */
async function messageOf(chunks: UIMessageChunk[]): Promise<AnswerMessage | undefined> {
  let last: AnswerMessage | undefined;
  for await (const message of readUIMessageStream<AnswerMessage>({
    stream: convertArrayToReadableStream(chunks),
  })) {
    last = message;
  }
  return last;
}

/** The system prompt of one model call. */
function instructionsOf(call: LanguageModelV4StreamOptions | undefined): string {
  return (call?.prompt ?? []).flatMap((m) => (m.role === "system" ? [m.content] : [])).join("\n");
}

/** The conversation of one model call, as "role: text" lines. */
function conversationOf(call: LanguageModelV4StreamOptions | undefined): string[] {
  return (call?.prompt ?? []).flatMap((message) => {
    if (message.role === "system" || message.role === "tool") return [];
    const text = message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
    return [`${message.role}: ${text}`];
  });
}

function toolNamesOf(call: LanguageModelV4StreamOptions | undefined): string[] {
  return (call?.tools ?? []).map((tool) => tool.name).sort();
}

/** The text of every tool result one model call was shown. */
function toolOutputsOf(call: LanguageModelV4StreamOptions | undefined): string[] {
  return (call?.prompt ?? []).flatMap((message) =>
    message.role === "tool"
      ? message.content.flatMap((part) =>
          part.type === "tool-result" && part.output.type === "text" ? [part.output.value] : [],
        )
      : [],
  );
}

/** The question a model call answers: the last user message. */
function questionOf(call: LanguageModelV4StreamOptions): string {
  const last = conversationOf(call).at(-1) ?? "";
  return last.replace(/^user: /, "");
}

/** The answer rows of a session, with the columns that never leave the server. */
async function storedAnswers(orgId: string, sessionId: string) {
  return withOrgContext(db, orgId, (tx) =>
    tx
      .select({
        parts: chatMessages.parts,
        metadata: chatMessages.metadata,
        tokenUsage: chatMessages.tokenUsage,
        modelUsed: chatMessages.modelUsed,
        keySource: chatMessages.keySource,
      })
      .from(chatMessages)
      .where(and(eq(chatMessages.sessionId, sessionId), eq(chatMessages.role, "assistant")))
      .orderBy(asc(chatMessages.createdAt)),
  );
}

/** What a console spy printed, as the console prints it. */
function printedBy(spy: { mock: { calls: unknown[][] } }): string {
  return spy.mock.calls.map((args) => format(...args)).join("\n");
}

/** The answer's text part is closed before the finish part, however the stream ended. */
function expectTextClosedBeforeFinish(chunks: Array<{ type: string }>): void {
  const types = chunks.map((chunk) => chunk.type);
  expect(types).toContain("text-start");
  expect(types.indexOf("text-end")).toBeGreaterThan(-1);
  expect(types.indexOf("text-end")).toBeLessThan(types.indexOf("finish"));
}

/** What listChatMessages returns, as "role: text" lines. */
async function transcriptOf(orgId: string, sessionId: string): Promise<string[]> {
  const messages = await listChatMessages(db, { orgId, sessionId });
  return messages.map((message) => `${message.role}: ${message.text}`);
}

describe("an answer", () => {
  it("streams its status, its text and a finish part with its metadata, and is stored", async () => {
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    const answer = createAnswerer(depsWith(streamingModel([answerStep("The answer is 42.")])));

    const outcome = await answer(ask(session, "What is the answer?"));
    const response = responseOf(outcome);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    expect(response.headers.get("cache-control")).toBe("no-cache, no-transform");
    expect(response.headers.get("x-accel-buffering")).toBe("no");
    const { chunks } = await readAnswer(outcome);

    expect(chunks.slice(0, 3).map((chunk) => chunk.type)).toEqual([
      "start",
      "data-status",
      "data-status",
    ]);
    expect(statusesOf(chunks)).toEqual([
      { data: { phase: "preparing_source", mode: null }, transient: true },
      { data: { phase: "answering", mode: "source" }, transient: true },
    ]);
    // Only the answer goes over the wire: its text, as one text part, and no tool event.
    expect([...new Set(chunks.map((chunk) => chunk.type))]).toEqual([
      "start",
      "data-status",
      "text-start",
      "text-delta",
      "text-end",
      "finish",
    ]);
    expect(streamedText(chunks)).toBe("The answer is 42.");
    expect(chunks.at(-1)?.type).toBe("finish");
    const metadata = metadataOf(chunks);
    expect(metadata).toEqual({
      outcome: "answered",
      mode: "source",
      citations: [],
      wikiPages: [],
      reliedOn: null,
      notice: null,
      wikiOnly: null,
    });

    const message = await messageOf(chunks);
    expect(message?.metadata).toEqual(metadata);
    expect(message?.parts.flatMap((part) => (part.type === "text" ? [part.text] : []))).toEqual([
      "The answer is 42.",
    ]);
    expect(message?.parts.some((part) => part.type === "data-status")).toBe(false);

    const stored = await listChatMessages(db, { orgId: ORG_A, sessionId: session.id });
    expect(stored).toMatchObject([
      { role: "user", text: "What is the answer?", metadata: null },
      { role: "assistant", text: "The answer is 42.", metadata },
    ]);
  });

  it("lists what the agent read as its Sources: read_file ranges and wiki pages", async () => {
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    const model = streamingModel([
      { toolCalls: [READ_INDEX, { toolName: "read_wiki_page", input: { slug: "architecture" } }] },
      answerStep("`answer` in `src/index.ts` returns 42; see [Architecture](./architecture)."),
    ]);
    const answer = createAnswerer(depsWith(model));

    const { chunks } = await readAnswer(await answer(ask(session, "Where is the answer?")));

    const metadata = metadataOf(chunks);
    expect(metadata).toEqual({
      outcome: "answered",
      mode: "source",
      citations: [{ path: "src/index.ts", startLine: 1, endLine: 2 }],
      wikiPages: [{ slug: "architecture", title: "Title of architecture" }],
      reliedOn: null,
      notice: null,
      wikiOnly: null,
    });
    const outputs = toolOutputsOf(model.doStreamCalls[1]);
    expect(outputs.some((output) => output.startsWith("src/index.ts (lines 1-2 of 3)"))).toBe(true);
    expect(outputs.some((output) => output.startsWith('Wiki page "architecture"'))).toBe(true);
    const [row] = await storedAnswers(ORG_A, session.id);
    expect(row?.metadata).toEqual(metadata);
  });

  it("says what it relied on: what the model named, checked against what it read", async () => {
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    const model = streamingModel([
      { toolCalls: [READ_INDEX, { toolName: "read_wiki_page", input: { slug: "architecture" } }] },
      answerStep("`answer` returns 42.", {
        files: [
          // Lines 1-3, of which read_file returned 1-2; and a file it never read.
          { path: "./src/index.ts", startLine: 1, endLine: 3 },
          { path: "src/other.ts", startLine: 1, endLine: 9 },
        ],
        // A page it read, with a title of the model's own, and one it never read.
        wikiPages: [{ slug: "architecture", title: "Layers" }, { slug: "storage" }],
      }),
    ]);
    const answer = createAnswerer(depsWith(model));

    const { chunks } = await readAnswer(await answer(ask(session, "What does it return?")));

    const metadata = metadataOf(chunks);
    expect(metadata.reliedOn).toEqual({
      citations: [{ path: "src/index.ts", startLine: 1, endLine: 2 }],
      wikiPages: [{ slug: "architecture", title: "Title of architecture" }],
    });
    // Everything read is still listed in citations and wikiPages.
    expect(metadata.citations).toEqual([{ path: "src/index.ts", startLine: 1, endLine: 2 }]);
    expect(metadata.wikiPages).toEqual([{ slug: "architecture", title: "Title of architecture" }]);
    const [row] = await storedAnswers(ORG_A, session.id);
    expect(row?.metadata).toEqual(metadata);
  });

  it("counts a read in the answer's own step as read", async () => {
    // The ledgers are read once the stream has ended, so a file read alongside the answer call
    // is among what was read when the answer's files are checked.
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    const model = streamingModel([
      {
        toolCalls: [
          READ_INDEX,
          {
            toolName: "answer",
            input: {
              markdown: "`answer` returns 42.",
              files: [{ path: "src/index.ts", startLine: 1, endLine: 2 }],
              wikiPages: [],
            },
          },
        ],
      },
    ]);
    const answer = createAnswerer(depsWith(model));

    const { chunks } = await readAnswer(await answer(ask(session, "What does it return?")));

    const metadata = metadataOf(chunks);
    expect(metadata.outcome).toBe("answered");
    expect(metadata.reliedOn).toEqual({
      citations: [{ path: "src/index.ts", startLine: 1, endLine: 2 }],
      wikiPages: [],
    });
    const [row] = await storedAnswers(ORG_A, session.id);
    expect(row?.metadata).toEqual(metadata);
  });

  it("grounds the model in the pinned wiki and gives it the code and the wiki to read", async () => {
    const { session, fullName } = await sessionOn({ visibility: "public", orgId: ORG_A });
    const model = streamingModel([answerStep("By returning 42.")]);
    const answer = createAnswerer(depsWith(model));

    await readAnswer(await answer(ask(session, "How is the answer computed?")));

    const call = model.doStreamCalls[0];
    const instructions = instructionsOf(call);
    expect(instructions).toContain(`GitHub repository ${fullName} at commit ${WIKI_SHA}`);
    expect(instructions).toContain(LLMS_MARKER);
    expect(instructions).toContain(OVERVIEW_MARKER);
    expect(instructions).toContain("using only these slugs: overview, architecture, storage.");
    expect(instructions).toContain("Never invent a file path");
    expect(instructions).toContain(
      "- Finish by calling answer, once: the explanation in markdown, and the file ranges and " +
        "wiki pages it rests on in files and wikiPages.",
    );
    // Neither the prompt nor a tool speaks of a list of Sources.
    expect(instructions).not.toContain("Sources");
    expect(toolNamesOf(call)).toEqual([
      "answer",
      "glob",
      "grep",
      "list_dir",
      "read_file",
      "read_wiki_page",
    ]);
    expect(call?.tools?.find((tool) => tool.name === "read_file")).toMatchObject({
      description: expect.stringContaining(
        "Read the code you describe: an answer rests only on lines you have read.",
      ) as unknown,
    });
    for (const tool of call?.tools ?? []) {
      expect(tool.type === "function" ? tool.description : "").not.toContain("Sources");
    }
    // The answer tool's schema reaches the provider exactly as written.
    expect(call?.tools?.find((tool) => tool.name === "answer")).toMatchObject({
      inputSchema: ANSWER_INPUT_JSON_SCHEMA,
    });
    expect(call?.toolChoice).toEqual({ type: "required" });
    // A step that may still read gets the reading limit.
    expect(call?.maxOutputTokens).toBe(LIMITS.maxReadingOutputTokens);
    expect(conversationOf(call)).toEqual(["user: How is the answer computed?"]);
  });

  it("stores its token usage, summed over its steps, and its model, and never streams them", async () => {
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    const model = streamingModel([{ toolCalls: [READ_INDEX] }, answerStep("It returns 42.")]);
    const answer = createAnswerer(depsWith(model));

    const { raw } = await readAnswer(await answer(ask(session, "What does it return?")));

    expect(await storedAnswers(ORG_A, session.id)).toMatchObject([
      {
        tokenUsage: {
          inputTokens: 20,
          outputTokens: 10,
          totalTokens: 30,
          cacheReadTokens: 0,
          reasoningTokens: 0,
        },
        modelUsed: "openrouter:platform/model",
        keySource: "platform",
      },
    ]);
    expect(raw).not.toContain("totalTokens");
    expect(raw).not.toContain("platform/model");
    expect(raw).not.toContain(PLATFORM_KEY);
  });

  it("keeps the tools' events, a provider's metadata and its reasoning out of the stream", async () => {
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    // The OpenRouter adapter puts the reasoning of a step on that step's first tool call.
    const model = streamingModel([
      {
        toolCalls: [
          {
            toolName: "read_wiki_page",
            input: { slug: "architecture" },
            providerMetadata: {
              openrouter: {
                reasoning_details: [
                  { type: "reasoning.text", text: REASONING_MARKER, format: "unknown", index: 0 },
                ],
              },
            },
          },
        ],
      },
      answerStep("It is layered; see [Architecture](./architecture)."),
    ]);
    const answer = createAnswerer(depsWith(model));

    const { raw, chunks } = await readAnswer(await answer(ask(session, "How is it built?")));

    // No tool event reaches the browser, nor what the provider attached to one: the page the
    // agent read stays on the server.
    expect(chunks.filter((chunk) => chunk.type.startsWith("tool-"))).toEqual([]);
    expect(chunks.filter((chunk) => "providerMetadata" in chunk)).toEqual([]);
    expect(raw).not.toContain("providerMetadata");
    expect(raw).not.toContain(REASONING_MARKER);
    expect(raw).not.toContain("Body of architecture");
    expect(streamedText(chunks)).toBe("It is layered; see [Architecture](./architecture).");
    expect(metadataOf(chunks)).toEqual({
      outcome: "answered",
      mode: "source",
      citations: [],
      wikiPages: [{ slug: "architecture", title: "Title of architecture" }],
      reliedOn: null,
      notice: null,
      wikiOnly: null,
    });
  });

  it("must call a tool on every step, and the answer tool on the last the step budget allows", async () => {
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    // Reads for as long as it may call tools.
    const model = new MockLanguageModelV4({
      doStream: (options) =>
        Promise.resolve(
          streamResult(
            streamedParts(
              options.toolChoice?.type === "tool"
                ? answerStep("Read enough: 42.")
                : { toolCalls: [READ_INDEX] },
            ),
          ),
        ),
    });
    const answer = createAnswerer(depsWith(model, { limits: { ...LIMITS, maxSteps: 3 } }));

    const { chunks } = await readAnswer(await answer(ask(session, "Read it all?")));

    expect(model.doStreamCalls.map((call) => call.toolChoice)).toEqual([
      { type: "required" },
      { type: "required" },
      { type: "tool", toolName: "answer" },
    ]);
    expect(instructionsOf(model.doStreamCalls[2])).toContain(
      "You have no reads left. Call answer now, from what you have already read.",
    );
    // The last step keeps its tools, and the tool history Bedrock needs them for.
    expect(toolNamesOf(model.doStreamCalls[2])).toContain("read_file");
    expect(metadataOf(chunks).outcome).toBe("answered");
    expect(streamedText(chunks)).toBe("Read enough: 42.");
  });

  it("sends the reading output limit with a step that may read, the output limit with one that must answer", async () => {
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    // Reads for as long as it may call tools.
    const model = new MockLanguageModelV4({
      doStream: (options) =>
        Promise.resolve(
          streamResult(
            streamedParts(
              options.toolChoice?.type === "tool" ? answerStep("42.") : { toolCalls: [READ_INDEX] },
            ),
          ),
        ),
    });
    const answer = createAnswerer(
      depsWith(model, {
        limits: { ...LIMITS, maxSteps: 3, maxOutputTokens: 8_192, maxReadingOutputTokens: 1_024 },
      }),
    );

    await readAnswer(await answer(ask(session, "Short?")));

    expect(model.doStreamCalls.map((call) => call.maxOutputTokens)).toEqual([1_024, 1_024, 8_192]);
  });

  it("sends the reading output limit with a step that answers of its own accord", async () => {
    // Which step answers is the model's choice: only the step that must answer is known.
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    const model = streamingModel([{ toolCalls: [READ_INDEX] }, answerStep("42.")]);
    const answer = createAnswerer(
      depsWith(model, { limits: { ...LIMITS, maxReadingOutputTokens: 2_048 } }),
    );

    const { chunks } = await readAnswer(await answer(ask(session, "Short?")));

    expect(model.doStreamCalls.map((call) => call.maxOutputTokens)).toEqual([2_048, 2_048]);
    expect(metadataOf(chunks).outcome).toBe("answered");
  });

  it("never sends a reading step more than the output limit", async () => {
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    const model = streamingModel([{ toolCalls: [READ_INDEX] }, answerStep("42.")]);
    const answer = createAnswerer(
      depsWith(model, {
        limits: { ...LIMITS, maxOutputTokens: 2_048, maxReadingOutputTokens: 16_384 },
      }),
    );

    await readAnswer(await answer(ask(session, "Short?")));

    expect(model.doStreamCalls.map((call) => call.maxOutputTokens)).toEqual([2_048, 2_048]);
  });

  it("reads files within its read budget, and is told plainly once it is spent", async () => {
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    // Line 1 as read_file returns it, "1", a tab, the line and a line break, is 37 bytes.
    const model = streamingModel([
      { toolCalls: [READ_INDEX] },
      { toolCalls: [{ toolName: "read_file", input: { path: "src/index.ts", startLine: 2 } }] },
      answerStep("It returns 42, from what I could read."),
    ]);
    const answer = createAnswerer(depsWith(model, { limits: { ...LIMITS, maxReadBytes: 30 } }));

    const { chunks } = await readAnswer(await answer(ask(session, "Read it all?")));

    const readFile = model.doStreamCalls[0]?.tools?.find((tool) => tool.name === "read_file");
    expect(readFile).toMatchObject({
      description: expect.stringContaining("at most 30 bytes in all") as unknown,
    });
    const outputs = toolOutputsOf(model.doStreamCalls[2]);
    expect(outputs[0]).toContain("[line cut]");
    expect(outputs[0]).toContain("[cut: this answer has read its 30 bytes of files");
    expect(outputs[1]).toMatch(/^This answer has read its 30 bytes of files/);
    expect(metadataOf(chunks)).toMatchObject({
      outcome: "answered",
      citations: [{ path: "src/index.ts", startLine: 1, endLine: 1 }],
    });
  });

  it("must call the answer tool once the next prompt would pass its token budget", async () => {
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    const model = new MockLanguageModelV4({
      doStream: (options) =>
        Promise.resolve(
          streamResult(
            streamedParts(
              options.toolChoice?.type === "tool"
                ? answerStep("That is 42.")
                : { toolCalls: [READ_INDEX] },
              { input: 100, output: 5 },
            ),
          ),
        ),
    });
    const answer = createAnswerer(depsWith(model, { limits: { ...LIMITS, maxPromptTokens: 50 } }));

    const { chunks } = await readAnswer(await answer(ask(session, "Read it?")));

    expect(model.doStreamCalls.map((call) => call.toolChoice?.type)).toEqual(["required", "tool"]);
    // The step that must answer gets the whole output limit, the reading step the lower one.
    expect(model.doStreamCalls.map((call) => call.maxOutputTokens)).toEqual([
      LIMITS.maxReadingOutputTokens,
      LIMITS.maxOutputTokens,
    ]);
    expect(metadataOf(chunks).outcome).toBe("answered");
  });

  it("ends the answer, incomplete, when the last step reads instead of answering", async () => {
    // A provider that ignores the named tool choice: the read must not run, and nothing follows.
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    const model = streamingModel([
      { toolCalls: [READ_INDEX] },
      {
        toolCalls: [{ toolName: "read_file", input: { path: "src/index.ts", startLine: 3 } }],
      },
      answerStep("Never asked."),
    ]);
    const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const answer = createAnswerer(depsWith(model, { limits: { ...LIMITS, maxSteps: 2 } }));

      const { chunks } = await readAnswer(await answer(ask(session, "Reads again?")));

      expect(model.doStreamCalls).toHaveLength(2);
      expect(model.doStreamCalls[1]?.toolChoice).toEqual({ type: "tool", toolName: "answer" });
      expect(metadataOf(chunks)).toMatchObject({
        outcome: "incomplete",
        notice: INCOMPLETE_NOTICE,
        citations: [{ path: "src/index.ts", startLine: 1, endLine: 2 }],
      });
      expect(printedBy(warned)).toContain("without the tool call it had to make");
      expect(printedBy(warned)).toContain("tool choice answer");
    } finally {
      warned.mockRestore();
    }
  });

  it("makes no further call after a forced step that broke its tool choice", async () => {
    // The prompt budget forces the step, and the provider answers with an invalid call to
    // another tool: the AI SDK gives that call an error output, which alone would go on.
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    const model = new MockLanguageModelV4({
      doStream: (options) =>
        Promise.resolve(
          streamResult(
            streamedParts(
              options.toolChoice?.type === "tool"
                ? { toolCalls: [{ toolName: "read_file", input: { path: 3 } }] }
                : { toolCalls: [READ_INDEX] },
              { input: 100, output: 5 },
            ),
          ),
        ),
    });
    const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const answer = createAnswerer(
        depsWith(model, { limits: { ...LIMITS, maxPromptTokens: 50 } }),
      );

      const { chunks } = await readAnswer(await answer(ask(session, "Read it?")));

      expect(model.doStreamCalls.map((call) => call.toolChoice?.type)).toEqual([
        "required",
        "tool",
      ]);
      expect(metadataOf(chunks)).toMatchObject({
        outcome: "incomplete",
        notice: INCOMPLETE_NOTICE,
      });
    } finally {
      warned.mockRestore();
    }
  });

  it("streams the answer as the model writes it, in more than one piece", async () => {
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    const markdown =
      "`answer` in `src/index.ts` returns the number 42, which every caller reads as is.";
    const answer = createAnswerer(depsWith(streamingModel([answerStep(markdown)])));

    const { chunks } = await readAnswer(await answer(ask(session, "In pieces?")));

    expect(chunks.filter((chunk) => chunk.type === "text-delta").length).toBeGreaterThan(1);
    expect(streamedText(chunks)).toBe(markdown);
  });

  it("drops what the model writes outside the answer: never streamed, never stored", async () => {
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    const model = streamingModel([
      { text: "Let me look at the code first.", toolCalls: [READ_INDEX] },
      answerStep("It returns 42."),
    ]);
    const answer = createAnswerer(depsWith(model));

    const { raw, chunks } = await readAnswer(await answer(ask(session, "What does it return?")));

    expect(raw).not.toContain("Let me look");
    expect(streamedText(chunks)).toBe("It returns 42.");
    expect(metadataOf(chunks).outcome).toBe("answered");
    expect(await transcriptOf(ORG_A, session.id)).toEqual([
      "user: What does it return?",
      "assistant: It returns 42.",
    ]);
  });

  it("takes the first call to the answer tool as final, and stops there", async () => {
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    const model = streamingModel([
      {
        toolCalls: [
          { toolName: "answer", input: { markdown: "First.", files: [], wikiPages: [] } },
          { toolName: "answer", input: { markdown: "Second.", files: [], wikiPages: [] } },
        ],
      },
      answerStep("Never asked."),
    ]);
    const answer = createAnswerer(depsWith(model));

    const { chunks } = await readAnswer(await answer(ask(session, "Twice?")));

    expect(model.doStreamCalls).toHaveLength(1);
    expect(streamedText(chunks)).toBe("First.");
    expect(metadataOf(chunks).outcome).toBe("answered");
  });

  it("clones a public repository anonymously, and lets the clone run past the answer", async () => {
    const { session, repoId, fullName } = await sessionOn({ visibility: "public", orgId: ORG_A });
    const asked: Array<{
      request: Parameters<RepoCache["ensureCheckout"]>[0];
      token: string | null;
    }> = [];
    const repoCache = cacheThat(async (request) => {
      asked.push({ request, token: await request.getToken() });
      return checkout;
    });
    const answer = createAnswerer(depsWith(streamingModel([answerStep("42.")]), { repoCache }));

    await readAnswer(await answer(ask(session, "Anonymous?")));

    expect(asked).toHaveLength(1);
    expect(asked[0]?.request).toMatchObject({
      repoId,
      commitSha: WIKI_SHA,
      cloneUrl: `https://github.com/${fullName}.git`,
    });
    expect(asked[0]?.request.signal).toBeUndefined();
    expect(asked[0]?.token).toBeNull();
  });

  it("clones a private repository with a token from the Organization's own installation", async () => {
    const { session, repoId, fullName } = await sessionOn({ visibility: "private", orgId: ORG_A });
    const [repo] = await db
      .select({ githubId: repos.githubId })
      .from(repos)
      .where(eq(repos.id, repoId));
    await recordInstallation(db, { orgId: ORG_A, installationId: "4242", accountLogin: "acme" });
    const github: GithubClient = {
      ...githubSeeingNothing,
      getRepoAsInstallation: (installationId, owner, name) =>
        Promise.resolve(
          installationId === "4242" && repo && `${owner}/${name}` === fullName
            ? {
                githubId: repo.githubId,
                fullName,
                visibility: "private",
                defaultBranch: "main",
                sizeKb: 1,
                cloneUrl: `https://github.com/${fullName}.git`,
                description: null,
                language: null,
                stars: 0,
              }
            : null,
        ),
      mintInstallationToken: (installationId) =>
        installationId === "4242"
          ? Promise.resolve(INSTALLATION_TOKEN)
          : Promise.reject(new Error(`installation ${installationId} was never granted`)),
    };
    const tokens: Array<string | null> = [];
    const repoCache = cacheThat(async (request) => {
      tokens.push(await request.getToken());
      return checkout;
    });
    const model = streamingModel([answerStep("A private answer.")]);
    const built: Array<{ modelId: string; apiKey: string }> = [];
    const openRouterModelFactory: ModelFactory = (modelId, apiKey) => {
      built.push({ modelId, apiKey });
      return model;
    };
    const answer = createAnswerer(depsWith(model, { repoCache, github, openRouterModelFactory }));

    const { raw, chunks } = await readAnswer(await answer(ask(session, "Private?")));

    expect(tokens).toEqual([INSTALLATION_TOKEN]);
    expect(built).toEqual([{ modelId: "org/model", apiKey: ORG_KEY }]);
    expect(metadataOf(chunks)).toMatchObject({ outcome: "answered", mode: "source" });
    expect(raw).not.toContain(INSTALLATION_TOKEN);
    expect(raw).not.toContain(ORG_KEY);
    expect(await storedAnswers(ORG_A, session.id)).toMatchObject([
      { modelUsed: "openrouter:org/model", keySource: "org" },
    ]);
  });
});

describe("the steps of an answer", () => {
  it("names each successful read in a transient status part, as its ledger records it", async () => {
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    const model = streamingModel([
      // A path written with ./, and a range past the end of a 3-line file.
      {
        toolCalls: [
          { toolName: "read_file", input: { path: "./src/index.ts", startLine: 1, endLine: 80 } },
        ],
      },
      { toolCalls: [{ toolName: "read_wiki_page", input: { slug: "./architecture" } }] },
      answerStep("`answer` in `src/index.ts` returns 42."),
    ]);
    const answer = createAnswerer(depsWith(model));

    const { chunks } = await readAnswer(await answer(ask(session, "What does it return?")));

    // The path read_file normalised and the lines it returned; the title the wiki gave.
    expect(statusesOf(chunks)).toEqual([
      { data: { phase: "preparing_source", mode: null }, transient: true },
      { data: { phase: "answering", mode: "source" }, transient: true },
      {
        data: {
          phase: "reading",
          read: { kind: "file", path: "src/index.ts", startLine: 1, endLine: 3 },
        },
        transient: true,
      },
      {
        data: {
          phase: "reading",
          read: { kind: "wiki", slug: "architecture", title: "Title of architecture" },
        },
        transient: true,
      },
    ]);
    // Here each read is a step of its own before the answer's, so every step comes before the
    // answer's text; still no tool event goes out.
    const types = chunks.map((chunk) => chunk.type);
    expect(types.lastIndexOf("data-status")).toBeLessThan(types.indexOf("text-delta"));
    expect([...new Set(types)]).toEqual([
      "start",
      "data-status",
      "text-start",
      "text-delta",
      "text-end",
      "finish",
    ]);
    // Nothing of the steps is kept: not in the message useChat builds, nor in storage.
    const message = await messageOf(chunks);
    expect(message?.parts.some((part) => part.type === "data-status")).toBe(false);
    const [stored] = await storedAnswers(ORG_A, session.id);
    expect(JSON.stringify(stored)).not.toContain('"phase"');
  });

  it("sends nothing for a read that fails", async () => {
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    const model = streamingModel([
      {
        toolCalls: [
          { toolName: "read_file", input: { path: "src/missing.ts" } },
          { toolName: "read_file", input: { path: "../outside.ts" } },
          { toolName: "read_file", input: { path: "src/index.ts", startLine: 9 } },
          { toolName: "read_wiki_page", input: { slug: "no-such-page" } },
          { toolName: "read_wiki_page", input: { slug: "Not A Slug" } },
        ],
      },
      answerStep("Nothing could be read."),
    ]);
    const answer = createAnswerer(depsWith(model));

    const { chunks } = await readAnswer(await answer(ask(session, "What is in there?")));

    expect(statusesOf(chunks).map((status) => status.data)).toEqual([
      { phase: "preparing_source", mode: null },
      { phase: "answering", mode: "source" },
    ]);
    expect(metadataOf(chunks)).toMatchObject({ citations: [], wikiPages: [] });
  });

  it("sends one searching part per search, which names nothing it searched or found", async () => {
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    const model = streamingModel([
      {
        toolCalls: [
          { toolName: "grep", input: { pattern: "return 42" } },
          { toolName: "glob", input: { pattern: "*.ts" } },
          { toolName: "list_dir", input: { path: "." } },
        ],
      },
      answerStep("It returns a number."),
    ]);
    const answer = createAnswerer(depsWith(model));

    const { raw, chunks } = await readAnswer(await answer(ask(session, "Where is 42?")));

    expect(statusesOf(chunks).map((status) => status.data)).toEqual([
      { phase: "preparing_source", mode: null },
      { phase: "answering", mode: "source" },
      { phase: "searching" },
      { phase: "searching" },
      { phase: "searching" },
    ]);
    expect(raw).not.toContain("return 42");
    expect(raw).not.toContain("index.ts");
    // A search is no Citation.
    expect(metadataOf(chunks)).toMatchObject({ citations: [], wikiPages: [] });
  });
});

describe("an answer from the wiki only", () => {
  it("reads the wiki alone when the checkout is not ready in time, and says so", async () => {
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    const model = streamingModel([
      { toolCalls: [{ toolName: "read_wiki_page", input: { slug: "storage" } }] },
      answerStep("The wiki says values live in a store."),
    ]);
    const answer = createAnswerer(
      depsWith(model, {
        // A clone still running: it never settles while the answer waits.
        repoCache: cacheThat(() => new Promise<string>(() => undefined)),
        limits: { ...LIMITS, checkoutWaitMs: 50 },
      }),
    );

    const { chunks } = await readAnswer(await answer(ask(session, "Where do values live?")));

    expect(statusesOf(chunks).map((status) => status.data)).toEqual([
      { phase: "preparing_source", mode: null },
      { phase: "answering", mode: "wiki_only" },
      { phase: "reading", read: { kind: "wiki", slug: "storage", title: "Title of storage" } },
    ]);
    expect(toolNamesOf(model.doStreamCalls[0])).toEqual(["answer", "read_wiki_page"]);
    expect(instructionsOf(model.doStreamCalls[0])).toContain(
      "Its code is not available for this answer",
    );
    expect(metadataOf(chunks)).toEqual({
      outcome: "answered",
      mode: "wiki_only",
      citations: [],
      wikiPages: [{ slug: "storage", title: "Title of storage" }],
      reliedOn: null,
      notice: WIKI_ONLY_NOTICES.checkout_pending,
      wikiOnly: WIKI_ONLY_NOTICES.checkout_pending,
    });
  });

  it("relies on the wiki pages it read, and on no file, since none can be read", async () => {
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    const model = streamingModel([
      { toolCalls: [{ toolName: "read_wiki_page", input: { slug: "storage" } }] },
      answerStep("The wiki says values live in a store.", {
        files: [{ path: "src/index.ts", startLine: 1, endLine: 2 }],
        wikiPages: [{ slug: "storage" }],
      }),
    ]);
    const answer = createAnswerer(
      depsWith(model, {
        repoCache: cacheThat(() => new Promise<string>(() => undefined)),
        limits: { ...LIMITS, checkoutWaitMs: 50 },
      }),
    );

    const { chunks } = await readAnswer(await answer(ask(session, "Where do values live?")));

    const metadata = metadataOf(chunks);
    expect(metadata.mode).toBe("wiki_only");
    expect(metadata.reliedOn).toEqual({
      citations: [],
      wikiPages: [{ slug: "storage", title: "Title of storage" }],
    });
    const [row] = await storedAnswers(ORG_A, session.id);
    expect(row?.metadata).toEqual(metadata);
  });

  it("reads the wiki alone when the checkout fails, as for a revoked grant", async () => {
    const { session } = await sessionOn({ visibility: "private", orgId: ORG_A });
    // A miss: the cache asks for a token, and no installation of the Organization sees the
    // repository any more.
    const repoCache = cacheThat(async (request) => {
      await request.getToken();
      return checkout;
    });
    const model = streamingModel([answerStep("From the wiki: 42.")]);
    const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const answer = createAnswerer(depsWith(model, { repoCache, github: githubSeeingNothing }));

      const { chunks } = await readAnswer(await answer(ask(session, "Still readable?")));

      expect(toolNamesOf(model.doStreamCalls[0])).toEqual(["answer", "read_wiki_page"]);
      expect(metadataOf(chunks)).toMatchObject({
        outcome: "answered",
        mode: "wiki_only",
        notice: WIKI_ONLY_NOTICES.checkout_failed,
        wikiOnly: WIKI_ONLY_NOTICES.checkout_failed,
      });
      expect(printedBy(warned)).toContain("answering from the wiki");
    } finally {
      warned.mockRestore();
    }
  });

  it("reads the wiki alone, minting no token, when the repository has left the Workspace", async () => {
    const { session, repoId, fullName } = await sessionOn({ visibility: "private", orgId: ORG_A });
    const [repo] = await db
      .select({ githubId: repos.githubId })
      .from(repos)
      .where(eq(repos.id, repoId));
    // The Organization's installation still reads the repository: only its Workspace entry goes.
    await recordInstallation(db, { orgId: ORG_A, installationId: "4242", accountLogin: "acme" });
    const githubCalls: string[] = [];
    const github: GithubClient = {
      ...githubSeeingNothing,
      getRepoAsInstallation: (installationId, owner, name) => {
        githubCalls.push(`getRepoAsInstallation ${installationId} ${owner}/${name}`);
        return Promise.resolve({
          githubId: repo!.githubId,
          fullName,
          visibility: "private",
          defaultBranch: "main",
          sizeKb: 1,
          cloneUrl: `https://github.com/${fullName}.git`,
          description: null,
          language: null,
          stars: 0,
        });
      },
      mintInstallationToken: (installationId) => {
        githubCalls.push(`mintInstallationToken ${installationId}`);
        return Promise.resolve(INSTALLATION_TOKEN);
      },
    };
    await withOrgContext(db, ORG_A, (tx) =>
      tx
        .delete(workspaceRepos)
        .where(and(eq(workspaceRepos.orgId, ORG_A), eq(workspaceRepos.repoId, repoId))),
    );
    // A miss: the cache asks for a token, and records why it got none.
    const refusals: unknown[] = [];
    const repoCache = cacheThat(async (request) => {
      await request.getToken().catch((error: unknown) => {
        refusals.push(error);
        throw error;
      });
      return checkout;
    });
    const model = streamingModel([answerStep("From the wiki: 42.")]);
    const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const answer = createAnswerer(depsWith(model, { repoCache, github }));

      const { raw, chunks } = await readAnswer(await answer(ask(session, "Still ours?")));

      expect(refusals).toHaveLength(1);
      expect(refusals[0]).toBeInstanceOf(SourceUnavailableError);
      expect((refusals[0] as Error).message).toBe(
        `repository ${repoId} is no longer in organization ${ORG_A}'s workspace`,
      );
      expect(githubCalls).toEqual([]);
      expect(metadataOf(chunks)).toMatchObject({
        outcome: "answered",
        mode: "wiki_only",
        notice: WIKI_ONLY_NOTICES.checkout_failed,
        wikiOnly: WIKI_ONLY_NOTICES.checkout_failed,
      });
      expect(raw).not.toContain(INSTALLATION_TOKEN);
    } finally {
      warned.mockRestore();
    }
  });

  it("still says it read the wiki only when the member stops it", async () => {
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    const answer = createAnswerer(
      depsWith(stallingModel("From the wiki so far"), {
        repoCache: cacheThat(() => new Promise<string>(() => undefined)),
        limits: { ...LIMITS, checkoutWaitMs: 50 },
      }),
    );
    const stop = new AbortController();

    const reading = readGradually(await answer(ask(session, "Stop it?", stop.signal)));
    await reading.until("From the wiki so far");
    stop.abort();
    const { chunks } = await reading.rest();

    expect(metadataOf(chunks)).toMatchObject({
      outcome: "stopped",
      mode: "wiki_only",
      notice: STOPPED_NOTICE,
      wikiOnly: WIKI_ONLY_NOTICES.checkout_pending,
    });
  });
});

describe("a question refused before it is answered", () => {
  it("counts against the chat Guardrail even when its answer failed, and past it stores nothing", async () => {
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_Q });
    const model = new MockLanguageModelV4({
      doStream: (options) =>
        questionOf(options) === "Fails?"
          ? Promise.reject(upstreamUnavailable())
          : Promise.resolve(streamResult(streamedParts(answerStep("Fine.")))),
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const answer = createAnswerer(depsWith(model, { questionLimit: 2 }));

      const failed = await readAnswer(await answer(ask(session, "Fails?")));
      expect(metadataOf(failed.chunks).outcome).toBe("failed");
      await readAnswer(await answer(ask(session, "Works?")));
      const calls = model.doStreamCalls.length;

      expect(await answer(ask(session, "One too many?"))).toEqual({
        kind: "quota_exceeded",
        limit: 2,
      });
      expect(model.doStreamCalls).toHaveLength(calls);
      expect(await transcriptOf(ORG_Q, session.id)).toEqual([
        "user: Fails?",
        "assistant: ",
        "user: Works?",
        "assistant: Fine.",
      ]);
    } finally {
      logged.mockRestore();
    }
  });

  it("closes a session whose pinned revision is no longer published", async () => {
    const { session, repoId } = await sessionOn({ visibility: "public", orgId: ORG_A });
    await quarantinePublicRevisions(db, repoId);
    const model = streamingModel([]);

    expect(await createAnswerer(depsWith(model))(ask(session, "Still there?"))).toEqual({
      kind: "session_closed",
    });
    expect(model.doStreamCalls).toHaveLength(0);
    expect(await transcriptOf(ORG_A, session.id)).toEqual([]);
  });

  it("answers a private wiki of an Organization with no LLM Configuration on Clavis's key", async () => {
    const { session } = await sessionOn({ visibility: "private", orgId: ORG_B });
    const model = streamingModel([answerStep("Clavis pays.")]);
    const built: Array<{ modelId: string; apiKey: string }> = [];
    const openRouterModelFactory: ModelFactory = (modelId, apiKey) => {
      built.push({ modelId, apiKey });
      return model;
    };
    const answer = createAnswerer(depsWith(model, { openRouterModelFactory }));

    const { raw, chunks } = await readAnswer(await answer(ask(session, "Who pays?")));

    expect(built).toEqual([{ modelId: "platform/model", apiKey: PLATFORM_KEY }]);
    expect(metadataOf(chunks).outcome).toBe("answered");
    expect(raw).not.toContain(PLATFORM_KEY);
    expect(await transcriptOf(ORG_B, session.id)).toEqual([
      "user: Who pays?",
      "assistant: Clavis pays.",
    ]);
    expect(await storedAnswers(ORG_B, session.id)).toMatchObject([
      { modelUsed: "openrouter:platform/model", keySource: "platform" },
    ]);
  });

  it("answers one question at a time in a session", async () => {
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    const { session: other } = await sessionOn({ visibility: "public", orgId: ORG_A });
    const model = new MockLanguageModelV4({
      doStream: (options) =>
        Promise.resolve(
          questionOf(options) === "First?"
            ? stallingResult("Still thinking", options.abortSignal)
            : streamResult(streamedParts(answerStep("Done."))),
        ),
    });
    const answer = createAnswerer(depsWith(model));
    const stop = new AbortController();

    const first = readGradually(await answer(ask(session, "First?", stop.signal)));
    await first.until("Still thinking");
    expect(await answer(ask(session, "Second?"))).toEqual({ kind: "busy" });
    const elsewhere = await readAnswer(await answer(ask(other, "Elsewhere?")));
    expect(metadataOf(elsewhere.chunks).outcome).toBe("answered");

    stop.abort();
    await first.rest();
    const again = await readAnswer(await answer(ask(session, "Second, again?")));
    expect(metadataOf(again.chunks).outcome).toBe("answered");
    expect(await transcriptOf(ORG_A, session.id)).toEqual([
      "user: First?",
      "assistant: Still thinking",
      "user: Second, again?",
      "assistant: Done.",
    ]);
  });
});

describe("a question on Clavis's key once the Organization spent its question budget", () => {
  /**
   * An answer stored in a session of its own in `orgId`, whose model read `inputTokens` on
   * Clavis's key: what the Organization's earlier questions spent today.
   */
  async function earlierAnswer(orgId: string, inputTokens: number): Promise<void> {
    const { session } = await sessionOn({ visibility: "public", orgId });
    await withOrgContext(db, orgId, (tx) =>
      tx.insert(chatMessages).values({
        sessionId: session.id,
        orgId,
        role: "assistant",
        parts: [],
        tokenUsage: { inputTokens, outputTokens: 0 },
        keySource: "platform",
      }),
    );
  }

  const budget = PLATFORM_SPEND.orgQuestionsDailyBudgetMicros;
  // $0.22 per million tokens in: 4,545,455 tokens cost 1,000,000.1 micro-dollars, rounded up to
  // 1,000,001, just over $1; 4,545,454 cost 999,999.88, rounded up to 1,000,000, exactly $1;
  // 4,545,450 cost 999,999, just under it.
  const OVER = 4_545_455;
  const AT = 4_545_454;
  const UNDER = 4_545_450;

  beforeAll(async () => {
    expect(costMicros({ inputTokens: OVER, outputTokens: 0 }, PLATFORM_SPEND.price)).toBe(
      budget + 1,
    );
    expect(costMicros({ inputTokens: AT, outputTokens: 0 }, PLATFORM_SPEND.price)).toBe(budget);
    expect(costMicros({ inputTokens: UNDER, outputTokens: 0 }, PLATFORM_SPEND.price)).toBe(
      budget - 1,
    );
    await saveOrgLlmConfig(db, MASTER_KEY, {
      orgId: ORG_OWN_KEY,
      model: "org/model",
      apiKey: ORG_KEY,
    });
    await earlierAnswer(ORG_SPENT, OVER);
    await earlierAnswer(ORG_BELOW, UNDER);
    await earlierAnswer(ORG_AT, AT);
    await earlierAnswer(ORG_OWN_KEY, OVER);
  });

  it("is refused on a public wiki and on a private one with no LLM Configuration, storing nothing", async () => {
    expect(await orgQuestionSpentMicros(db, ORG_SPENT, PLATFORM_SPEND.price)).toBe(budget + 1);
    for (const visibility of ["public", "private"] as const) {
      const { session } = await sessionOn({ visibility, orgId: ORG_SPENT });
      const model = streamingModel([]);

      expect(await createAnswerer(depsWith(model))(ask(session, "One more?"))).toEqual({
        kind: "question_budget_spent",
      });
      expect(model.doStreamCalls).toHaveLength(0);
      expect(await transcriptOf(ORG_SPENT, session.id)).toEqual([]);
    }
  });

  it("is refused once the Organization spent its budget exactly, storing nothing", async () => {
    expect(await orgQuestionSpentMicros(db, ORG_AT, PLATFORM_SPEND.price)).toBe(budget);
    for (const visibility of ["public", "private"] as const) {
      const { session } = await sessionOn({ visibility, orgId: ORG_AT });
      const model = streamingModel([]);

      expect(await createAnswerer(depsWith(model))(ask(session, "Exactly spent?"))).toEqual({
        kind: "question_budget_spent",
      });
      expect(model.doStreamCalls).toHaveLength(0);
      expect(await transcriptOf(ORG_AT, session.id)).toEqual([]);
    }
  });

  it("refuses each question of a session at the budget alike, never as busy", async () => {
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_AT });
    const model = streamingModel([]);
    // One answerer, as the chat service keeps: a refusal must leave the session free to ask.
    const answer = createAnswerer(depsWith(model));

    expect(await answer(ask(session, "One more?"))).toEqual({ kind: "question_budget_spent" });
    expect(await answer(ask(session, "And again?"))).toEqual({ kind: "question_budget_spent" });
    expect(model.doStreamCalls).toHaveLength(0);
    expect(await transcriptOf(ORG_AT, session.id)).toEqual([]);
  });

  it("is answered just under the budget, whatever another Organization spent", async () => {
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_BELOW });
    const model = streamingModel([answerStep("Still room.")]);

    const { chunks } = await readAnswer(
      await createAnswerer(depsWith(model))(ask(session, "Room left?")),
    );

    expect(metadataOf(chunks).outcome).toBe("answered");
    expect(await storedAnswers(ORG_BELOW, session.id)).toMatchObject([{ keySource: "platform" }]);
  });

  it("is answered on the Organization's own key, whatever Clavis's key spent", async () => {
    const { session } = await sessionOn({ visibility: "private", orgId: ORG_OWN_KEY });
    const model = streamingModel([answerStep("On our key.")]);

    const { chunks } = await readAnswer(
      await createAnswerer(depsWith(model))(ask(session, "Who pays?")),
    );

    expect(metadataOf(chunks).outcome).toBe("answered");
    expect(await storedAnswers(ORG_OWN_KEY, session.id)).toMatchObject([{ keySource: "org" }]);
    // A public wiki is always answered on Clavis's key, so there its budget still holds.
    const { session: onPublic } = await sessionOn({ visibility: "public", orgId: ORG_OWN_KEY });
    expect(await createAnswerer(depsWith(model))(ask(onPublic, "And here?"))).toEqual({
      kind: "question_budget_spent",
    });
  });
});

describe("an answer that does not finish", () => {
  it("is stored as streamed, stopped, when the member stops it", async () => {
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    const answer = createAnswerer(depsWith(stallingModel("Partial answer")));
    const stop = new AbortController();

    const reading = readGradually(await answer(ask(session, "Stop me?", stop.signal)));
    await reading.until("Partial answer");
    stop.abort();
    const { chunks } = await reading.rest();

    expectTextClosedBeforeFinish(chunks);
    const metadata = metadataOf(chunks);
    expect(metadata).toMatchObject({ outcome: "stopped", notice: STOPPED_NOTICE });
    expect(await listChatMessages(db, { orgId: ORG_A, sessionId: session.id })).toMatchObject([
      { role: "user", text: "Stop me?" },
      { role: "assistant", text: "Partial answer", metadata },
    ]);
  });

  it("is stored as streamed, incomplete, when the time budget runs out", async () => {
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    const answer = createAnswerer(
      depsWith(stallingModel("Slow answer"), { limits: { ...LIMITS, answerTimeoutMs: 1_000 } }),
    );

    const { chunks } = await readAnswer(await answer(ask(session, "Too slow?")));

    expectTextClosedBeforeFinish(chunks);
    expect(metadataOf(chunks)).toMatchObject({ outcome: "incomplete", notice: INCOMPLETE_NOTICE });
    const [, stored] = await listChatMessages(db, { orgId: ORG_A, sessionId: session.id });
    expect(stored?.text).toBe(streamedText(chunks));
  });

  it("is stored as streamed, incomplete, when the answer is cut at the output limit", async () => {
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    const model = streamingModel([{ answerCut: "Half an ans" }]);
    const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const { chunks } = await readAnswer(
        await createAnswerer(depsWith(model))(ask(session, "Long?")),
      );

      expect(metadataOf(chunks)).toMatchObject({
        outcome: "incomplete",
        notice: INCOMPLETE_NOTICE,
        reliedOn: null,
      });
      expect(streamedText(chunks)).toBe("Half an ans");
      expect(await transcriptOf(ORG_A, session.id)).toEqual([
        "user: Long?",
        "assistant: Half an ans",
      ]);
      // The step ended without the call it had to make: logged, never a failure.
      expect(printedBy(warned)).toContain("ended (length) without the tool call it had to make");
    } finally {
      warned.mockRestore();
    }
  });

  it("is incomplete, and shows nothing, when the model answers in plain text", async () => {
    // Only a provider that ignores the tool choice lets a model do so.
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    const model = streamingModel([{ text: "A plain answer, never streamed." }]);
    const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const { raw, chunks } = await readAnswer(
        await createAnswerer(depsWith(model))(ask(session, "Plain?")),
      );

      expect(metadataOf(chunks)).toMatchObject({
        outcome: "incomplete",
        notice: INCOMPLETE_NOTICE,
      });
      expect(raw).not.toContain("A plain answer");
      expect(await transcriptOf(ORG_A, session.id)).toEqual(["user: Plain?", "assistant: "]);
    } finally {
      warned.mockRestore();
    }
  });

  it("is incomplete when the answer tool's input has no markdown, and ends there", async () => {
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    const model = streamingModel([
      { toolCalls: [{ toolName: "answer", input: { files: [], wikiPages: [] } }] },
      answerStep("Never asked: an answer call is final."),
    ]);

    const { chunks } = await readAnswer(
      await createAnswerer(depsWith(model))(ask(session, "Broken?")),
    );

    expect(model.doStreamCalls).toHaveLength(1);
    expect(metadataOf(chunks)).toMatchObject({
      outcome: "incomplete",
      notice: INCOMPLETE_NOTICE,
      reliedOn: null,
    });
    expect(streamedText(chunks)).toBe("");
  });

  it("is stored as streamed, incomplete, when the answer tool's input is not JSON", async () => {
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    const input = '{"markdown":"Half of it", "files": [}';
    const model = new MockLanguageModelV4({
      doStream: () =>
        Promise.resolve(
          streamResult([
            { type: "stream-start", warnings: [] },
            { type: "tool-input-start", id: "broken", toolName: "answer" },
            { type: "tool-input-delta", id: "broken", delta: input.slice(0, 25) },
            { type: "tool-input-delta", id: "broken", delta: input.slice(25) },
            { type: "tool-input-end", id: "broken" },
            { type: "tool-call", toolCallId: "broken", toolName: "answer", input },
            {
              type: "finish",
              finishReason: { unified: "tool-calls", raw: undefined },
              usage: {
                inputTokens: {
                  total: 10,
                  noCache: 10,
                  cacheRead: undefined,
                  cacheWrite: undefined,
                },
                outputTokens: { total: 5, text: 5, reasoning: undefined },
              },
            },
          ]),
        ),
    });

    const { chunks } = await readAnswer(
      await createAnswerer(depsWith(model))(ask(session, "Broken?")),
    );

    expect(model.doStreamCalls).toHaveLength(1);
    expect(metadataOf(chunks)).toMatchObject({ outcome: "incomplete", notice: INCOMPLETE_NOTICE });
    expect(await transcriptOf(ORG_A, session.id)).toEqual([
      "user: Broken?",
      "assistant: Half of it",
    ]);
  });

  it("is incomplete when the model says nothing", async () => {
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    const model = streamingModel([answerStep("")]);

    const { chunks } = await readAnswer(
      await createAnswerer(depsWith(model))(ask(session, "Anything?")),
    );

    expect(metadataOf(chunks)).toMatchObject({ outcome: "incomplete", notice: INCOMPLETE_NOTICE });
  });

  it("is incomplete when the model writes a tool call as text in its answer", async () => {
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    const model = streamingModel([answerStep('Let me look.\n\nread_file(path="src/index.ts")')]);

    const { chunks } = await readAnswer(
      await createAnswerer(depsWith(model))(ask(session, "Look?")),
    );

    expect(metadataOf(chunks)).toMatchObject({
      outcome: "incomplete",
      notice: TOOL_CALL_TEXT_NOTICE,
    });
  });

  it("is incomplete when the model goes on in the Bedrock middleware's text for a tool call", async () => {
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    // A whole answer that goes on in the middleware's text instead of answering.
    const model = streamingModel([
      answerStep('[called read_file with {"path":"test/test.ts","startLine":1601}]'),
    ]);

    const { chunks } = await readAnswer(
      await createAnswerer(depsWith(model))(ask(session, "Where is that function tested?")),
    );

    expect(metadataOf(chunks)).toMatchObject({
      outcome: "incomplete",
      notice: TOOL_CALL_TEXT_NOTICE,
    });
  });

  it("fails with the Organization's key problem in a member's words, never the provider's", async () => {
    const { session } = await sessionOn({ visibility: "private", orgId: ORG_A });
    // The real OpenRouter adapter, answered as OpenRouter refuses a key.
    const openRouter = openRouterFetch({
      status: 401,
      body: openRouterErrorBody(401, "User not found.", { raw: BODY_MARKER }),
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const answer = createAnswerer({
        ...depsWith(streamingModel([])),
        openRouterModelFactory: createOpenRouterModelFactory({ fetch: openRouter.fetch }),
      });

      const { raw, chunks } = await readAnswer(await answer(ask(session, "Is my key fine?")));

      expect(openRouter.requests).toHaveLength(1);
      expect(openRouter.requests[0]?.headers.get("authorization")).toBe(`Bearer ${ORG_KEY}`);
      const metadata = metadataOf(chunks);
      expect(metadata).toMatchObject({ outcome: "failed", notice: { code: "llm_invalid_key" } });
      expect(metadata.notice?.message).toMatch(/then ask again\.$/);
      for (const secret of [BODY_MARKER, "User not found", ORG_KEY]) {
        expect(raw).not.toContain(secret);
      }
      const [row] = await storedAnswers(ORG_A, session.id);
      expect(row?.metadata).toEqual(metadata);
      expect(JSON.stringify(row)).not.toContain(BODY_MARKER);
      // The log keeps the provider's message for operators (redactForLog), never the key.
      expect(printedBy(logged)).not.toContain(ORG_KEY);
    } finally {
      logged.mockRestore();
    }
  });

  it("fails generically when the upstream breaks off, and keeps what was streamed", async () => {
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    // OpenRouter's in-stream error object, as its adapter emits it mid-answer.
    const model = streamingModel([
      {
        answerCut: "The answer begins",
        error: { code: 502, message: "Provider disconnected", metadata: { raw: BODY_MARKER } },
      },
    ]);
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const { raw, chunks } = await readAnswer(
        await createAnswerer(depsWith(model))(ask(session, "Break off?")),
      );

      expect(metadataOf(chunks)).toMatchObject({
        outcome: "failed",
        notice: { code: "answer_failed" },
      });
      expect(raw).not.toContain(BODY_MARKER);
      expect(raw).not.toContain("Provider disconnected");
      expect(await transcriptOf(ORG_A, session.id)).toEqual([
        "user: Break off?",
        "assistant: The answer begins",
      ]);
    } finally {
      logged.mockRestore();
      warned.mockRestore();
    }
  });

  it("fails, and is stored, when what grounds it cannot be read", async () => {
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    const model = streamingModel([answerStep("Never asked.")]);
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const answer = createAnswerer(depsWith(model, { db: dbFailingReadsOf(revisionArtifacts) }));

      const { chunks } = await readAnswer(await answer(ask(session, "Grounded?")));

      // It failed before it knew whether it could read the code, so it gives no reason for
      // reading the wiki only, as an answer stored before that reason existed gives none.
      const metadata = metadataOf(chunks);
      expect(metadata).toMatchObject({ outcome: "failed", notice: { code: "answer_failed" } });
      expect(metadata).not.toHaveProperty("wikiOnly");
      expect(model.doStreamCalls).toHaveLength(0);
      const [row] = await storedAnswers(ORG_A, session.id);
      expect(row?.metadata).toEqual(metadata);
      expect(printedBy(logged)).toContain("an answer failed");
    } finally {
      logged.mockRestore();
    }
  });

  it("logs an answer it cannot store, without its text, and still ends the stream", async () => {
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    const answer = createAnswerer(depsWith(stallingModel("Unstorable words")));
    const stop = new AbortController();
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const reading = readGradually(await answer(ask(session, "Gone?", stop.signal)));
      await reading.until("Unstorable words");
      // The session disappears mid-answer: the answer row has nothing left to belong to.
      await withOrgContext(db, ORG_A, async (tx) => {
        await tx.delete(chatMessages).where(eq(chatMessages.sessionId, session.id));
        await tx.delete(chatSessions).where(eq(chatSessions.id, session.id));
      });
      stop.abort();
      const { chunks } = await reading.rest();

      expect(metadataOf(chunks).outcome).toBe("stopped");
      const printed = printedBy(logged);
      expect(printed).toContain("could not be stored");
      expect(printed).not.toContain("Unstorable words");
    } finally {
      logged.mockRestore();
    }
  });
});

/** A model that answers its calls in turn with `results`, each given its call's abort signal. */
function scriptedModel(
  results: Array<(abortSignal: AbortSignal | undefined) => LanguageModelV4StreamResult>,
): MockLanguageModelV4 {
  let next = 0;
  return new MockLanguageModelV4({
    doStream: ({ abortSignal }) => {
      const result = results[next];
      next += 1;
      if (result === undefined) {
        throw new Error(`scriptedModel: call ${next} has no script (${results.length} given)`);
      }
      return Promise.resolve(result(abortSignal));
    },
  });
}

/** Runs `run` with console.warn silenced, and hands back what it printed. */
async function warningsOf(run: () => Promise<void>): Promise<string> {
  const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    await run();
    return printedBy(warned);
  } finally {
    warned.mockRestore();
  }
}

/** The part every provider stream opens with. */
const STREAM_START: LanguageModelV4StreamPart = { type: "stream-start", warnings: [] };

/** A time budget the tests below must stay well inside: they end their answers sooner. */
const SHORT_BUDGET = { ...LIMITS, answerTimeoutMs: 15_000 };

describe("a model call that goes on after the answer call", () => {
  it("is ended once the answer call is complete, and the answer is stored with the usage known", async () => {
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    const model = scriptedModel([
      () => streamResult(streamedParts({ toolCalls: [READ_INDEX] }, { input: 10, output: 5 })),
      // The answer call comes back whole, then the model writes on, toward its output limit,
      // and its step never reaches the finish that would carry its usage.
      (abortSignal) =>
        endlessResult(
          [
            ...partsBeforeFinish(
              answerStep("It returns 42.", {
                files: [{ path: "src/index.ts", startLine: 1, endLine: 2 }],
              }),
            ),
            { type: "text-start", id: "after-the-answer" },
          ],
          () => [{ type: "text-delta", id: "after-the-answer", delta: "and on " }],
          abortSignal,
        ),
    ]);
    const answer = createAnswerer(depsWith(model, { limits: SHORT_BUDGET }));
    let read: ReadAnswer | undefined;
    const started = Date.now();

    const warnings = await warningsOf(async () => {
      read = await readAnswer(await answer(ask(session, "What does it return?")));
    });

    expect(Date.now() - started).toBeLessThan(SHORT_BUDGET.answerTimeoutMs / 2);
    const { raw, chunks } = read ?? { raw: "", chunks: [] };
    expect(model.doStreamCalls[1]?.abortSignal?.aborted).toBe(true);
    expectTextClosedBeforeFinish(chunks);
    expect(streamedText(chunks)).toBe("It returns 42.");
    expect(raw).not.toContain("and on");
    const metadata = metadataOf(chunks);
    expect(metadata).toMatchObject({
      outcome: "answered",
      notice: null,
      reliedOn: { citations: [{ path: "src/index.ts", startLine: 1, endLine: 2 }], wikiPages: [] },
    });
    // The provider reports a step's usage only with its finish, which never came: the usage
    // stored is what is known, the steps that finished.
    expect(await storedAnswers(ORG_A, session.id)).toMatchObject([
      {
        parts: [{ type: "text", text: "It returns 42." }],
        metadata,
        tokenUsage: {
          inputTokens: 10,
          outputTokens: 5,
          totalTokens: 15,
          cacheReadTokens: 0,
          reasoningTokens: 0,
        },
      },
    ]);
    expect(warnings).toContain("after its answer call came back");
    expect(warnings).toContain("that step's tokens are not recorded");
  });

  it("keeps the usage of an answer step whose finish comes a moment after its call", async () => {
    // A provider sends the step's usage in its last events, just after the call: the call is
    // not cut before them.
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    const model = scriptedModel([
      (abortSignal) =>
        timedResult(
          [
            {
              afterMs: 0,
              parts: [STREAM_START, ...answerCallParts("It returns 42.")],
            },
            { afterMs: 200, parts: [toolCallsFinish({ input: 30, output: 7 })] },
          ],
          abortSignal,
        ),
    ]);
    const answer = createAnswerer(depsWith(model, { limits: SHORT_BUDGET }));

    const { chunks } = await readAnswer(await answer(ask(session, "What does it return?")));

    expect(metadataOf(chunks).outcome).toBe("answered");
    expect(model.doStreamCalls[0]?.abortSignal?.aborted).toBe(false);
    expect(await storedAnswers(ORG_A, session.id)).toMatchObject([
      { tokenUsage: { inputTokens: 30, outputTokens: 7, totalTokens: 37 } },
    ]);
  });

  it("is ended after an invalid answer call too, and the answer is incomplete", async () => {
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    const model = scriptedModel([
      (abortSignal) =>
        endlessResult(
          [
            ...partsBeforeFinish({
              toolCalls: [{ toolName: "answer", input: { files: [], wikiPages: [] } }],
            }),
            { type: "text-start", id: "after-the-answer" },
          ],
          () => [{ type: "text-delta", id: "after-the-answer", delta: "and on " }],
          abortSignal,
        ),
    ]);
    const answer = createAnswerer(depsWith(model, { limits: SHORT_BUDGET }));
    let read: ReadAnswer | undefined;
    const started = Date.now();

    await warningsOf(async () => {
      read = await readAnswer(await answer(ask(session, "Broken?")));
    });

    expect(Date.now() - started).toBeLessThan(SHORT_BUDGET.answerTimeoutMs / 2);
    expect(model.doStreamCalls[0]?.abortSignal?.aborted).toBe(true);
    expect(metadataOf(read?.chunks ?? [])).toMatchObject({
      outcome: "incomplete",
      notice: INCOMPLETE_NOTICE,
      reliedOn: null,
    });
  });
});

describe("an answer whose text stops growing", () => {
  it("is ended, incomplete, while its answer call is still open", async () => {
    // The model breaks a string escape and writes on inside the call: its input no longer
    // parses, so the answer's text stops growing, until the output limit would end it.
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    const text = "It is tested in `test/test.ts`:\n\n```ts\nassert.string(1, `Expected ";
    const spiral = brokenEscapeAnswer(text);
    const model = scriptedModel([
      (abortSignal) => endlessResult(spiral.parts, () => [spiral.spiralPart()], abortSignal),
    ]);
    const answer = createAnswerer(
      depsWith(model, { limits: { ...SHORT_BUDGET, answerStallMs: 300 } }),
    );
    let read: ReadAnswer | undefined;
    const started = Date.now();

    const warnings = await warningsOf(async () => {
      read = await readAnswer(await answer(ask(session, "Where is that tested?")));
    });

    expect(Date.now() - started).toBeLessThan(SHORT_BUDGET.answerTimeoutMs / 2);
    const chunks = read?.chunks ?? [];
    expect(model.doStreamCalls[0]?.abortSignal?.aborted).toBe(true);
    expectTextClosedBeforeFinish(chunks);
    expect(streamedText(chunks)).toBe(text);
    expect(metadataOf(chunks)).toMatchObject({
      outcome: "incomplete",
      notice: INCOMPLETE_NOTICE,
      reliedOn: null,
    });
    expect(await transcriptOf(ORG_A, session.id)).toEqual([
      "user: Where is that tested?",
      `assistant: ${text}`,
    ]);
    expect(warnings).toContain("stopped growing");
  });

  it.each([
    ["opens its call at once, then sends its whole input after a long pause", true],
    ["sends its call whole, input and all, after a long pause", false],
  ])("is never cut before its first text: a provider that %s", async (_shape, opensFirst) => {
    // Some providers send a tool call's input in one piece: no text shows until the end, and
    // however long the model takes to write it, the wait for text never starts.
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    const call = answerCallParts("Sent in one piece.");
    const [callStart, ...callRest] = call;
    const model = scriptedModel([
      (abortSignal) =>
        timedResult(
          [
            {
              afterMs: 0,
              parts: [STREAM_START, ...(opensFirst && callStart ? [callStart] : [])],
            },
            {
              afterMs: 900,
              parts: [...(opensFirst ? callRest : call), toolCallsFinish()],
            },
          ],
          abortSignal,
        ),
    ]);
    const answer = createAnswerer(
      depsWith(model, { limits: { ...SHORT_BUDGET, answerStallMs: 300 } }),
    );

    const { chunks } = await readAnswer(await answer(ask(session, "One piece?")));

    expect(model.doStreamCalls[0]?.abortSignal?.aborted).toBe(false);
    expect(metadataOf(chunks).outcome).toBe("answered");
    expect(streamedText(chunks)).toBe("Sent in one piece.");
  });

  it("waits afresh after each piece of text, and while the call names its sources", async () => {
    // Each pause is shorter than the wait, while the whole answer takes longer than it.
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    // The call's start, its input in five pieces, its end and the tool call.
    const [start, one, two, three, four, sources, end, toolCall] = answerCallParts(
      "One two three four",
      ['{"markdown":"One', " two", " three", ' four"', ',"files":[],"wikiPages":[]}'],
    );
    const groups = [
      { afterMs: 0, parts: [STREAM_START, start, one] },
      { afterMs: 300, parts: [two] },
      { afterMs: 300, parts: [three] },
      { afterMs: 300, parts: [four] },
      // The markdown is closed: the call names its sources, and the text does not grow.
      { afterMs: 500, parts: [sources, end, toolCall, toolCallsFinish()] },
    ].map((group) => ({
      afterMs: group.afterMs,
      parts: group.parts.filter((part) => part !== undefined),
    }));
    const model = scriptedModel([(abortSignal) => timedResult(groups, abortSignal)]);
    const answer = createAnswerer(
      depsWith(model, { limits: { ...SHORT_BUDGET, answerStallMs: 1_000 } }),
    );

    const { chunks } = await readAnswer(await answer(ask(session, "Slowly?")));

    expect(model.doStreamCalls[0]?.abortSignal?.aborted).toBe(false);
    expect(metadataOf(chunks).outcome).toBe("answered");
    expect(streamedText(chunks)).toBe("One two three four");
  });
});

describe("an answer whose reading step runs to its output limit", () => {
  /** What a model that runs on writes: 1,600 characters of text that never become a tool call. */
  const RUNAWAY = "and so on ".repeat(160);
  const FINAL_STEP = "You have no reads left. Call answer now, from what you have already read.";

  /** One model call's messages, without its instructions. */
  function messagesOf(call: LanguageModelV4StreamOptions | undefined) {
    return (call?.prompt ?? []).filter((message) => message.role !== "system");
  }

  it("answers in one more step that must call answer, from what was read before the cut", async () => {
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    const model = streamingModel([
      { toolCalls: [READ_INDEX] },
      { text: RUNAWAY, finishReason: "length" },
      answerStep("It returns 42."),
    ]);
    const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const answer = createAnswerer(depsWith(model));

      const { chunks } = await readAnswer(await answer(ask(session, "What does it return?")));

      expect(model.doStreamCalls.map((call) => [call.toolChoice, call.maxOutputTokens])).toEqual([
        [{ type: "required" }, LIMITS.maxReadingOutputTokens],
        [{ type: "required" }, LIMITS.maxReadingOutputTokens],
        [{ type: "tool", toolName: "answer" }, LIMITS.maxOutputTokens],
      ]);
      const answering = model.doStreamCalls[2];
      expect(instructionsOf(answering)).toContain(FINAL_STEP);
      // The conversation as the cut step was given it: the read and its result, nothing the
      // cut step wrote.
      expect(messagesOf(answering)).toEqual(messagesOf(model.doStreamCalls[1]));
      expect(JSON.stringify(answering?.prompt)).not.toContain("and so on");
      // Its tools stay, for the tool history Bedrock needs them for.
      expect(toolNamesOf(answering)).toContain("read_file");
      expect(metadataOf(chunks)).toMatchObject({
        outcome: "answered",
        notice: null,
        citations: [{ path: "src/index.ts", startLine: 1, endLine: 2 }],
      });
      expect(streamedText(chunks)).toBe("It returns 42.");
      expect(await transcriptOf(ORG_A, session.id)).toEqual([
        "user: What does it return?",
        "assistant: It returns 42.",
      ]);
    } finally {
      warned.mockRestore();
    }
  });

  it("answers so too when the cut step stopped inside a call to a reading tool", async () => {
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    const model = streamingModel([
      { toolCalls: [READ_INDEX] },
      { callCut: { toolName: "grep", input: `{"pattern":"${"a|".repeat(8)}` } },
      answerStep("It returns 42."),
    ]);
    const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const answer = createAnswerer(depsWith(model));

      const { chunks } = await readAnswer(await answer(ask(session, "What does it return?")));

      expect(model.doStreamCalls.map((call) => call.toolChoice)).toEqual([
        { type: "required" },
        { type: "required" },
        { type: "tool", toolName: "answer" },
      ]);
      expect(metadataOf(chunks).outcome).toBe("answered");
      expect(streamedText(chunks)).toBe("It returns 42.");
    } finally {
      warned.mockRestore();
    }
  });

  it("stores the token usage of every step, the cut one and the one after it included", async () => {
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    const model = streamingModel(
      [
        { toolCalls: [READ_INDEX] },
        { text: RUNAWAY, finishReason: "length" },
        answerStep("It returns 42."),
      ],
      { input: 100, output: 7 },
    );
    const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await readAnswer(await createAnswerer(depsWith(model))(ask(session, "What?")));

      expect(await storedAnswers(ORG_A, session.id)).toMatchObject([
        { tokenUsage: { inputTokens: 300, outputTokens: 21, totalTokens: 321 } },
      ]);
    } finally {
      warned.mockRestore();
    }
  });

  it("logs what the cut step wrote by its size alone, and the step that answers after it", async () => {
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const runOn = streamingModel([
        { toolCalls: [READ_INDEX] },
        { text: RUNAWAY, finishReason: "length" },
        answerStep("It returns 42."),
      ]);
      await readAnswer(await createAnswerer(depsWith(runOn))(ask(session, "What?")));
      const cutInCall = streamingModel([
        { callCut: { toolName: "grep", input: `{"pattern":"${"a|".repeat(8)}` } },
        answerStep("It returns 42."),
      ]);
      await readAnswer(await createAnswerer(depsWith(cutInCall))(ask(session, "Where?")));

      const printed = printedBy(warned);
      expect(printed).toContain(
        `chat: a model step in Chat Session ${session.id} ended (length) without the tool call ` +
          "it had to make (tool choice required); it wrote 1600 characters of text, 0 of " +
          "reasoning and no unfinished tool call",
      );
      expect(printed).toContain(
        "it wrote 0 characters of text, 0 of reasoning and 28 of an unfinished call to grep",
      );
      expect(printed).toContain(
        `chat: Chat Session ${session.id} answers in one more step that must call answer, ` +
          "from what it read before the cut step",
      );
      expect(printed).not.toContain("and so on");
      expect(printed).not.toContain("a|a|");
    } finally {
      warned.mockRestore();
    }
  });

  it("makes one such step at most: one that must answer and runs to its limit ends the answer", async () => {
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    const model = streamingModel([
      { toolCalls: [READ_INDEX] },
      { text: RUNAWAY, finishReason: "length" },
      { text: RUNAWAY, finishReason: "length" },
      answerStep("Never asked."),
    ]);
    const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const answer = createAnswerer(depsWith(model));

      const { chunks } = await readAnswer(await answer(ask(session, "What?")));

      expect(model.doStreamCalls).toHaveLength(3);
      expect(metadataOf(chunks)).toMatchObject({
        outcome: "incomplete",
        notice: INCOMPLETE_NOTICE,
        reliedOn: null,
      });
      expect(streamedText(chunks)).toBe("");
      expect(printedBy(warned)).toContain("(tool choice answer)");
    } finally {
      warned.mockRestore();
    }
  });

  it("makes no further step when the last step the budgets allow runs to its limit", async () => {
    // That step already had to answer, with the whole output limit.
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    const model = streamingModel([
      { toolCalls: [READ_INDEX] },
      { text: RUNAWAY, finishReason: "length" },
      answerStep("Never asked."),
    ]);
    const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const answer = createAnswerer(depsWith(model, { limits: { ...LIMITS, maxSteps: 2 } }));

      const { chunks } = await readAnswer(await answer(ask(session, "What?")));

      expect(model.doStreamCalls.map((call) => call.toolChoice)).toEqual([
        { type: "required" },
        { type: "tool", toolName: "answer" },
      ]);
      expect(metadataOf(chunks)).toMatchObject({
        outcome: "incomplete",
        notice: INCOMPLETE_NOTICE,
      });
      expect(printedBy(warned)).not.toContain("answers in one more step");
    } finally {
      warned.mockRestore();
    }
  });

  it("makes no further step when the cut step's answer had begun", async () => {
    // What was streamed is the answer: a second call could not continue it.
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    const model = streamingModel([
      { toolCalls: [READ_INDEX] },
      { answerCut: "Half an ans" },
      answerStep("Never asked."),
    ]);
    const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const answer = createAnswerer(depsWith(model));

      const { chunks } = await readAnswer(await answer(ask(session, "Long?")));

      expect(model.doStreamCalls).toHaveLength(2);
      expect(metadataOf(chunks).outcome).toBe("incomplete");
      expect(streamedText(chunks)).toBe("Half an ans");
    } finally {
      warned.mockRestore();
    }
  });

  it("makes no further step when the cut step stopped for another reason than its limit", async () => {
    // A provider that ignores the tool choice: answering again would not change what it does.
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    const model = streamingModel([
      { toolCalls: [READ_INDEX] },
      { text: "A plain answer." },
      answerStep("Never asked."),
    ]);
    const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const answer = createAnswerer(depsWith(model));

      const { chunks } = await readAnswer(await answer(ask(session, "Plain?")));

      expect(model.doStreamCalls).toHaveLength(2);
      expect(metadataOf(chunks).outcome).toBe("incomplete");
    } finally {
      warned.mockRestore();
    }
  });

  it("keeps the answer's time budget in the step after the cut", async () => {
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    const steps: StreamedStep[] = [
      { toolCalls: [READ_INDEX] },
      { text: RUNAWAY, finishReason: "length" },
    ];
    const model = new MockLanguageModelV4({
      doStream: ({ abortSignal }) => {
        const step = steps.shift();
        return Promise.resolve(
          step === undefined
            ? stallingResult("It returns", abortSignal)
            : streamResult(streamedParts(step)),
        );
      },
    });
    const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const answer = createAnswerer(
        depsWith(model, { limits: { ...LIMITS, answerTimeoutMs: 1_000 } }),
      );

      const { chunks } = await readAnswer(await answer(ask(session, "Slow?")));

      expect(model.doStreamCalls).toHaveLength(3);
      expect(metadataOf(chunks)).toMatchObject({
        outcome: "incomplete",
        notice: INCOMPLETE_NOTICE,
      });
      expect(streamedText(chunks)).toBe("It returns");
    } finally {
      warned.mockRestore();
    }
  });
});

describe("how an answer ended", () => {
  /** A stream that finished: its last step a complete call to the answer tool. */
  const finished: AnswerState = {
    mode: "source",
    wikiOnly: null,
    toolNames: ["read_file", "read_wiki_page"],
    usage: ZERO_USAGE,
    finishReason: "tool-calls",
    answer: "complete",
    aborted: false,
    endedEarly: null,
    failure: null,
  };
  /** How it ended: with that text, the member still there, on the Platform Key. */
  const ended: Parameters<typeof settleAnswer>[1] = {
    text: "It returns 42.",
    stopped: false,
    keySource: "platform",
  };
  /** What fetch throws when the upstream's connection drops. */
  const dropped = { error: new TypeError("terminated") };
  const answered = { outcome: "answered", notice: null } as const;
  const stopped = { outcome: "stopped", notice: STOPPED_NOTICE } as const;
  const incomplete = { outcome: "incomplete", notice: INCOMPLETE_NOTICE } as const;
  const answerFailed = {
    outcome: "failed",
    notice: {
      code: "answer_failed",
      message: "Clavis could not finish this answer. Ask again in a moment.",
    },
  } as const;
  const orgKeyRejected = {
    outcome: "failed",
    notice: {
      code: "llm_invalid_key",
      message:
        "OpenRouter rejected this organization's API key: it is missing, invalid or revoked. " +
        "Save a valid key in the organization's LLM Configuration, then ask again.",
    },
  } as const;

  it.each<[string, Partial<AnswerState>, Partial<typeof ended>, ReturnType<typeof settleAnswer>]>([
    ["finished", {}, {}, answered],
    ["finished as the member left", {}, { stopped: true }, answered],
    ["aborted by the member", { aborted: true }, { stopped: true }, stopped],
    ["failed as the member left", { failure: dropped }, { stopped: true }, stopped],
    ["aborted by the time budget", { aborted: true }, {}, incomplete],
    [
      "aborted by the time budget as a call failed",
      { aborted: true, failure: dropped },
      {},
      incomplete,
    ],
    ["failed", { failure: dropped }, {}, answerFailed],
    [
      "failed on the organization's rejected key",
      { failure: { error: keyRejected() } },
      { keySource: "org" },
      orgKeyRejected,
    ],
    [
      "it never called the answer tool",
      { answer: "missing", finishReason: "error" },
      {},
      incomplete,
    ],
    [
      "its answer was cut at the output limit",
      { answer: "writing", finishReason: "length" },
      {},
      incomplete,
    ],
    ["its answer's input was broken", { answer: "broken" }, {}, incomplete],
    // The answerer ended the model call itself: the answer is its call, however the cut call
    // ended (in an abort, or failing with a dropped connection) and whatever the member did.
    [
      "its call was ended after the answer call",
      { endedEarly: "after_answer_call", aborted: true },
      {},
      answered,
    ],
    [
      "its call was ended after the answer call, failing as it was cut",
      { endedEarly: "after_answer_call", failure: dropped },
      { stopped: true },
      answered,
    ],
    [
      "its call was ended after a broken answer call",
      { endedEarly: "after_answer_call", answer: "broken", aborted: true },
      {},
      incomplete,
    ],
    [
      "its text stopped growing inside the answer call",
      { endedEarly: "stalled", answer: "writing", aborted: true, failure: dropped },
      {},
      incomplete,
    ],
    ["its text is empty", {}, { text: " \n\n " }, incomplete],
    [
      "its text writes a tool call",
      {},
      { text: 'Let me look. read_file(path="src/index.ts")' },
      { outcome: "incomplete", notice: TOOL_CALL_TEXT_NOTICE },
    ],
    [
      "finished from the wiki only",
      { mode: "wiki_only", wikiOnly: "checkout_pending" },
      {},
      { outcome: "answered", notice: WIKI_ONLY_NOTICES.checkout_pending },
    ],
  ])("is settled when %s", (_case, state, how, expected) => {
    expect(settleAnswer({ ...finished, ...state }, { ...ended, ...how })).toEqual(expected);
  });
});

describe("the history sent with a question", () => {
  /** Stores a question and, unless null, its answer, as earlier answers stored them. */
  async function seed(
    session: StoredSession,
    question: string,
    answer: { text: string; outcome: ChatAnswerOutcome } | null,
  ): Promise<void> {
    await addQuestion(db, { orgId: ORG_A, sessionId: session.id, text: question, limit: 1_000 });
    if (answer === null) return;
    await saveAnswer(db, {
      orgId: ORG_A,
      sessionId: session.id,
      text: answer.text,
      metadata: {
        outcome: answer.outcome,
        mode: "source",
        citations: [],
        wikiPages: [],
        notice:
          answer.outcome === "answered" ? null : { code: answer.outcome, message: "Not finished." },
      },
      usage: ZERO_USAGE,
      modelUsed: "openrouter:platform/model",
      keySource: "platform",
    });
  }

  async function conversationFor(session: StoredSession, historyMessages: number) {
    const model = streamingModel([answerStep("Next answer.")]);
    const answer = createAnswerer(depsWith(model, { limits: { ...LIMITS, historyMessages } }));
    await readAnswer(await answer(ask(session, "Q-now")));
    return conversationOf(model.doStreamCalls[0]);
  }

  it("is the recent exchanges that finished: an unfinished answer leaves with its question", async () => {
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    await seed(session, "Q1", { text: "A1", outcome: "answered" });
    await seed(session, "Q2", { text: "A2 cut", outcome: "incomplete" });
    await seed(session, "Q3", { text: "A3 stopped", outcome: "stopped" });
    await seed(session, "Q4", { text: "A4 failed", outcome: "failed" });
    await seed(session, "Q5", { text: "A5", outcome: "answered" });

    expect(await conversationFor(session, 4)).toEqual([
      "user: Q1",
      "assistant: A1",
      "user: Q5",
      "assistant: A5",
      "user: Q-now",
    ]);
  });

  it("leaves out a question that has no answer", async () => {
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    await seed(session, "Q1", { text: "A1", outcome: "answered" });
    // An answer that was never stored: the chat service stopped while it streamed.
    await seed(session, "Q2", null);
    await seed(session, "Q3", { text: "A3", outcome: "answered" });

    expect(await conversationFor(session, 12)).toEqual([
      "user: Q1",
      "assistant: A1",
      "user: Q3",
      "assistant: A3",
      "user: Q-now",
    ]);
  });

  it("never opens with an answer", async () => {
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    await seed(session, "Q1", { text: "A1", outcome: "answered" });
    await seed(session, "Q2", { text: "A2", outcome: "answered" });

    expect(await conversationFor(session, 3)).toEqual(["user: Q2", "assistant: A2", "user: Q-now"]);
  });

  it("holds an answer's markdown, not what its model named or read", async () => {
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    const model = streamingModel([
      { toolCalls: [READ_INDEX] },
      answerStep("It returns 42.", {
        files: [{ path: "src/index.ts", startLine: 1, endLine: 2 }],
      }),
      answerStep("Still 42."),
    ]);
    const answer = createAnswerer(depsWith(model));

    await readAnswer(await answer(ask(session, "What does it return?")));
    await readAnswer(await answer(ask(session, "And now?")));

    expect(conversationOf(model.doStreamCalls[2])).toEqual([
      "user: What does it return?",
      "assistant: It returns 42.",
      "user: And now?",
    ]);
  });

  it("is empty when the history budget is 0", async () => {
    const { session } = await sessionOn({ visibility: "public", orgId: ORG_A });
    await seed(session, "Q1", { text: "A1", outcome: "answered" });

    expect(await conversationFor(session, 0)).toEqual(["user: Q-now"]);
  });
});

/** What the OpenRouter adapter throws when OpenRouter rejects the key. */
function keyRejected(): APICallError {
  const body = openRouterErrorBody(401, "User not found.");
  return new APICallError({
    message: "User not found.",
    url: "https://openrouter.ai/api/v1/chat/completions",
    requestBodyValues: {},
    statusCode: 401,
    responseBody: JSON.stringify(body),
    data: body,
  });
}

/** What the OpenRouter adapter throws when no upstream can take the request. */
function upstreamUnavailable(): APICallError {
  const body = openRouterErrorBody(503, "No available model provider");
  return new APICallError({
    message: "No available model provider",
    url: "https://openrouter.ai/api/v1/chat/completions",
    requestBodyValues: {},
    statusCode: 503,
    responseBody: JSON.stringify(body),
    data: body,
  });
}
