// @vitest-environment node
import { request, type IncomingHttpHeaders } from "node:http";
import {
  UI_MESSAGE_STREAM_HEADERS,
  parseJsonEventStream,
  readUIMessageStream,
  uiMessageChunkSchema,
  type UIMessageChunk,
} from "ai";
import { publicWikiList, refreshSchedule } from "@clavis/shared";
import { beforeEach, describe, expect, it } from "vitest";
import { messageText, type ClavisChatMessage } from "@/lib/chat";
import {
  ACCOUNTS,
  ADDED_WIDGETS,
  ANSWER_DELTAS,
  ANSWER_METADATA,
  ASKED_LIST,
  ASKING_ORG,
  CHAT_LIST,
  CHAT_SESSION_IDS,
  CHAT_STARTED,
  DELETED_ORG,
  DELETED_ORG_INVENTORY,
  EMPTY_INVENTORY,
  EMPTY_ORG,
  EMPTY_WORKSPACE,
  INVENTORY,
  INVITATION,
  INVITATIONS,
  LAST_ADMIN_ORG,
  LLM_CONFIG_MEMBER,
  LONG_EXCHANGES,
  NEW_QUESTION,
  NO_CHATS,
  ORG,
  PUBLIC_WIKIS,
  READ_STEPS,
  REPO_IDS,
  REVIEWS,
  ROUTING_SHARED,
  SESSION_COOKIE,
  SHARED_LIST,
  SHARED_LIST_CHARLES,
  SLOW_DELTA,
  SLOW_QUESTION,
  STATUS_ANSWERING,
  STATUS_PREPARING,
  STEPS_QUESTION,
  WIDGETS_ADDED,
  WIKI,
  WORKSPACE,
  askedChat,
  membersOf,
  sessionOf,
} from "./browser/fixtures";
import {
  EXPIRED_SIGN_IN_REF,
  FAILING_SEARCH,
  answer,
  forgetAdds,
  startStubApi,
} from "./browser/stub-api";
import { answerChat, startStubChat, type StubStream } from "./browser/stub-chat";

// The stub services the browser tests run against (test/browser/). Importing the fixtures parses
// each one with its shared schema, so this file also fails on a fixture api-service or the chat
// service could never send.

const ADA = `theme=1; ${SESSION_COOKIE}=browser-test.signature`;
/** The other personas' cookies (fixtures.ts PERSONAS); any other value is Ada, as ADA's is. */
const NORA = `${SESSION_COOKIE}=nora.signature`;
const CHARLES = `${SESSION_COOKIE}=charles.signature`;
const GRACE = `${SESSION_COOKIE}=grace.signature`;
const ALAN = `${SESSION_COOKIE}=alan.signature`;
const DANA = `${SESSION_COOKIE}=dana.signature`;
const LARS = `${SESSION_COOKIE}=lars.signature`;
const BARBARA = `${SESSION_COOKIE}=barbara.signature`;
const ORG_API = `/api/orgs/${ORG.id}`;
/** Nora's Organization's routes: its Workspace starts empty. */
const NORTHWIND_API = `/api/orgs/${EMPTY_ORG.id}`;
const CHAT_API = `${ORG_API}/repos/${REPO_IDS.widgets}/chat/sessions`;
/** A repository id the Workspace does not have. */
const MISSING_REPO = "8a1f0c52-5d0e-4a8e-9a4c-2f1f8f7f6b99";

/** api-service's 404 for a name the Workspace does not hold. */
const NOT_IN_WORKSPACE = {
  status: 404,
  body: {
    error: "not_in_workspace",
    message: "This repository is not in this organization's workspace. Add it first.",
  },
};

/** Nora adds acme/widgets from its public wiki: the add the web-app sends, and its answer. */
function addAsNora(body: unknown = { ref: "acme/widgets", generate: false }) {
  return answer("POST", `${NORTHWIND_API}/repos`, NORA, JSON.stringify(body));
}

// The stub keeps an add until it restarts: each case starts from fixtures.ts's Workspaces.
beforeEach(() => {
  forgetAdds();
});

/**
 * The chat service's headers for an answer (src/qa/answer.ts): the AI SDK's, under its own
 * no-transform and X-Accel-Buffering, so no proxy holds the stream back.
 */
const CHAT_STREAM_HEADERS: Record<string, string> = {
  ...UI_MESSAGE_STREAM_HEADERS,
  "cache-control": "no-cache, no-transform",
  "x-accel-buffering": "no",
};

/**
 * The chunk types of one answer, in the chat service's order: the start, the two transient
 * status parts, one per read or search (`steps`), the answer's text as one text part, and the
 * finish part. No model step, tool, reasoning or error chunk goes over the wire.
 */
function answerTypes(deltas: number, steps = 0): string[] {
  return [
    "start",
    "data-status",
    "data-status",
    ...Array.from({ length: steps }, () => "data-status"),
    "text-start",
    ...Array.from({ length: deltas }, () => "text-delta"),
    "text-end",
    "finish",
  ];
}

interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

/** One raw request to a stub: its path is sent as written, unlike fetch's. */
function send(
  port: number,
  method: string,
  path: string,
  { cookie, body }: { cookie?: string; body?: string } = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    if (cookie) headers.cookie = cookie;
    if (body !== undefined) headers["content-type"] = "application/json";
    const outgoing = request({ host: "127.0.0.1", port, method, path, headers }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () =>
        resolve({
          status: response.statusCode ?? 0,
          headers: response.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        }),
      );
    });
    outgoing.on("error", reject);
    outgoing.end(body);
  });
}

async function get(port: number, path: string, cookie?: string): Promise<number> {
  return (await send(port, "GET", path, { cookie })).status;
}

/** A stream of the given items, in order. */
function streamOf<T>(items: readonly T[]): ReadableStream<T> {
  return new ReadableStream<T>({
    start(controller) {
      for (const item of items) controller.enqueue(item);
      controller.close();
    },
  });
}

/** An answer's chunks as the stub writes them: Server-Sent Events, then `[DONE]`. */
function eventsOf(answer: StubStream): string {
  const events = answer.stream.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`);
  return `${events.join("")}data: [DONE]\n\n`;
}

/**
 * Server-Sent Events as useChat reads them: each event parsed and checked with the AI SDK's
 * chunk schema, then the message built from the chunks.
 */
async function readAnswer(
  events: string,
): Promise<{ chunks: UIMessageChunk[]; message: ClavisChatMessage | undefined }> {
  const chunks: UIMessageChunk[] = [];
  const reader = parseJsonEventStream({
    stream: streamOf<Uint8Array>([new TextEncoder().encode(events)]),
    schema: uiMessageChunkSchema,
  }).getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value.success) throw value.error;
    chunks.push(value.value);
  }
  let message: ClavisChatMessage | undefined;
  for await (const update of readUIMessageStream<ClavisChatMessage>({
    stream: streamOf(chunks),
    terminateOnError: true,
  })) {
    message = update;
  }
  return { chunks, message };
}

describe("the browser tests' stub api-service", () => {
  it("reads a session from Better Auth's cookie only", () => {
    expect(answer("GET", "/api/auth/get-session", undefined)).toEqual({ status: 200, body: null });
    expect(answer("GET", "/api/auth/get-session", "theme=1").body).toBeNull();
    expect(answer("GET", "/api/auth/get-session", ADA).body).toMatchObject({
      user: { name: "Ada Lovelace" },
    });
  });

  it("serves the public wiki to anyone, a page by its slug, and 404 for another", () => {
    expect(answer("GET", "/api/public/wiki/acme/widgets", undefined).body).toBe(WIKI);
    expect(
      answer("GET", "/api/public/wiki/acme/widgets/pages/architecture", undefined),
    ).toMatchObject({
      status: 200,
      body: { page: { slug: "architecture" } },
    });
    expect(answer("GET", "/api/public/wiki/acme/widgets/pages/nope", undefined).status).toBe(404);
    expect(answer("GET", "/api/public/wiki/acme/other", undefined).status).toBe(404);
  });

  it("answers the public listing to anyone: a page at a time, searched as api-service searches", () => {
    const first = publicWikiList.parse(answer("GET", "/api/public/wikis", undefined).body);
    expect(first.wikis).toHaveLength(30);
    expect(first.wikis[0]?.fullName).toBe(WIKI.repo.fullName);
    expect(first.total).toBe(PUBLIC_WIKIS.length);
    const rest = publicWikiList.parse(
      answer("GET", `/api/public/wikis?cursor=${first.nextCursor}`, undefined).body,
    );
    expect([...first.wikis, ...rest.wikis]).toEqual(PUBLIC_WIKIS);
    expect(rest.nextCursor).toBeNull();

    const shelf = publicWikiList.parse(answer("GET", "/api/public/wikis?limit=6", ADA).body);
    expect(shelf.wikis).toEqual(PUBLIC_WIKIS.slice(0, 6));
    const found = publicWikiList.parse(
      answer("GET", "/api/public/wikis?q=WIDGETS%20http", undefined).body,
    );
    expect(found.wikis.map((wiki) => wiki.fullName)).toEqual(["acme/widgets"]);
    expect(answer("GET", "/api/public/wikis?q=fastify", undefined).body).toEqual({
      wikis: [],
      total: 0,
      nextCursor: null,
    });
  });

  it("refuses what api-service refuses, and any cursor outside the matches, and records it", async () => {
    const refused = [
      `q=${"x".repeat(101)}`,
      "q=a%00b",
      "limit=0",
      "limit=31",
      "limit=-1",
      "limit=1.5",
      "limit=abc",
      "limit=",
      "cursor=",
      "cursor=abc",
      "cursor=-1",
      "cursor=32",
      "cursor=1&q=widgets",
    ];
    const stub = await startStubApi(0);
    try {
      for (const query of refused) {
        const path = `/api/public/wikis?${query}`;
        expect(answer("GET", path, undefined), query).toMatchObject({
          status: 400,
          body: { error: "invalid_query" },
        });
        expect(await get(stub.port, path)).toBe(400);
      }
      expect(stub.unexpected).toEqual(refused.map((q) => `GET /api/public/wikis?${q} (400)`));
    } finally {
      await stub.close();
    }
  });

  it("fails the listing for one search on purpose, without recording it", async () => {
    const stub = await startStubApi(0);
    try {
      expect(await get(stub.port, `/api/public/wikis?q=${FAILING_SEARCH}`)).toBe(500);
      expect(stub.unexpected).toEqual([]);
    } finally {
      await stub.close();
    }
  });

  it("answers the Organization's routes to a signed-in member only", () => {
    expect(answer("GET", `${ORG_API}/repos`, undefined).status).toBe(401);
    expect(answer("GET", "/api/orgs/org_other/repos", ADA).status).toBe(403);
    expect(answer("GET", `${ORG_API}/repos`, ADA)).toEqual({ status: 200, body: WORKSPACE });
    expect(answer("GET", `${ORG_API}/notifications?limit=10`, ADA).status).toBe(200);
    expect(answer("GET", `${ORG_API}/github/install-url`, ADA).status).toBe(200);
    expect(answer("GET", `${ORG_API}/repos/${REPO_IDS.engine}/generation`, ADA)).toMatchObject({
      status: 200,
      body: { running: { phase: "pages", pagesDone: 3, pagesTotal: 8 } },
    });
    expect(
      answer("GET", `${ORG_API}/repos/${REPO_IDS.widgets}/wiki/pages/overview`, ADA),
    ).toMatchObject({ status: 200, body: { page: { slug: "overview" } } });
    expect(answer("GET", `${ORG_API}/repos/${REPO_IDS.ledger}/wiki`, ADA).status).toBe(404);
    expect(answer("POST", "/api/auth/organization/set-active", ADA).status).toBe(200);
  });

  it("answers the new Organization's routes to its admin, with nothing in its Workspace", () => {
    const empty = `/api/orgs/${EMPTY_ORG.id}`;
    expect(answer("GET", "/api/account", NORA).body).toEqual(ACCOUNTS.nora);
    expect(answer("GET", `${empty}/repos`, NORA)).toEqual({ status: 200, body: EMPTY_WORKSPACE });
    expect(answer("GET", `${empty}/llm-config`, NORA).status).toBe(200);
    expect(answer("GET", `${empty}/github/install-url`, NORA).status).toBe(200);
    expect(answer("GET", `${empty}/notifications?limit=10`, NORA).body).toMatchObject({
      notifications: [],
      unreadCount: 0,
    });
    expect(answer("GET", `${empty}/repos/${REPO_IDS.widgets}/wiki`, NORA)).toEqual({
      status: 404,
      body: { error: "not_found" },
    });
    // One Organization per account: Ada is no member of Northwind, nor Nora of Acme.
    expect(answer("GET", `${empty}/repos`, ADA).status).toBe(403);
    expect(answer("GET", `${ORG_API}/repos`, NORA).status).toBe(403);
  });

  it("names who is signed in by the session cookie's value, Ada for any other", () => {
    expect(answer("GET", "/api/auth/get-session", GRACE).body).toEqual(sessionOf("grace"));
    expect(answer("GET", "/api/auth/get-session", ADA).body).toEqual(sessionOf("ada"));
    expect(answer("GET", "/api/account", ADA).body).toEqual(ACCOUNTS.ada);
    expect(answer("GET", "/api/account", ALAN).body).toEqual({
      organization: null,
      invitations: [INVITATIONS.alan],
    });
    expect(answer("GET", "/api/account", undefined).status).toBe(401);
  });

  it("answers the invitation's review to the accounts it is open to, and no one else", () => {
    const review = `/api/account/invitations/${INVITATION.id}`;
    expect(answer("GET", review, GRACE)).toEqual({ status: 200, body: REVIEWS.grace });
    expect(answer("GET", `/api/account/invitations/${INVITATIONS.alan.id}`, ALAN)).toEqual({
      status: 200,
      body: REVIEWS.alan,
    });
    // One invitation per GitHub account: Alan cannot read Grace's, nor Ada anyone's.
    expect(answer("GET", review, ALAN).status).toBe(404);
    expect(answer("GET", review, ADA)).toEqual({
      status: 404,
      body: { error: "no_invitation", message: "There is no such invitation." },
    });
    for (const persona of ["dana", "lars", "lee"] as const) {
      const invitation = INVITATIONS[persona];
      expect(
        answer("GET", `/api/account/invitations/${invitation.id}`, `${SESSION_COOKIE}=${persona}.x`)
          .body,
      ).toEqual(REVIEWS[persona]);
    }
  });

  it("answers Acme's members and its deletion's list by role, and an admin's invitation", () => {
    expect(answer("GET", `${ORG_API}/members`, ADA).body).toEqual(membersOf("ada"));
    expect(answer("GET", `${ORG_API}/members`, CHARLES).body).toEqual(membersOf("charles"));
    expect(answer("GET", `${ORG_API}/deletion`, ADA).body).toEqual(INVENTORY);
    expect(answer("GET", `${ORG_API}/deletion`, CHARLES)).toEqual({
      status: 403,
      body: {
        error: "forbidden_role",
        message: "Only an admin of this Organization can do this.",
      },
    });
    expect(answer("GET", `${ORG_API}/github/install-url`, CHARLES).status).toBe(403);
    // Nora's Organization deletes only her; and a member may read, not change, the LLM setup.
    expect(answer("GET", `/api/orgs/${EMPTY_ORG.id}/deletion`, NORA).body).toEqual(EMPTY_INVENTORY);
    expect(answer("GET", `/api/orgs/${DELETED_ORG.id}/deletion`, DANA).body).toEqual(
      DELETED_ORG_INVENTORY,
    );
    expect(REVIEWS.dana?.outcome).toMatchObject({ inventory: DELETED_ORG_INVENTORY });
    // What the stub does not model of the other invitations' Organizations is unserved.
    expect(answer("GET", `/api/orgs/${LAST_ADMIN_ORG.id}/deletion`, LARS).unserved).toBe(true);
    expect(answer("GET", `${ORG_API}/llm-config`, CHARLES).body).toEqual(LLM_CONFIG_MEMBER);
    expect(answer("GET", `${ORG_API}/llm-config`, ADA).body).toMatchObject({ canManage: true });
  });

  it("answers an admin's invitation from its parsed body, and refuses one it cannot parse", () => {
    const invite = (body: unknown, cookie = ADA) =>
      answer("POST", `${ORG_API}/invitations`, cookie, JSON.stringify(body));
    const created = invite({ githubLogin: "ghopper", role: "admin" });
    expect(created.status).toBe(201);
    const { createdAt, expiresAt, githubLogin, role } = created.body as Record<string, string>;
    expect([githubLogin, role]).toEqual(["ghopper", "admin"]);
    expect(Date.parse(expiresAt!) - Date.parse(createdAt!)).toBe(7 * 24 * 3_600_000);
    for (const body of [
      { githubLogin: "ghopper" },
      { githubLogin: "not a login", role: "member" },
    ]) {
      expect(invite(body)).toMatchObject({
        status: 400,
        body: { error: "invalid_body" },
        refused: true,
      });
    }
    expect(answer("POST", `${ORG_API}/invitations`, ADA, "not json").refused).toBe(true);
    expect(invite({ githubLogin: "ghopper", role: "member" }, CHARLES).unserved).toBe(true);
  });

  it("answers an admin's refresh schedule of a private repository, and refuses the rest", () => {
    const schedule = (repoId: string, body: unknown, cookie = ADA) =>
      answer("PUT", `${ORG_API}/repos/${repoId}/refresh-schedule`, cookie, JSON.stringify(body));
    const before = Date.now();
    const saved = schedule(REPO_IDS.ledger, { intervalHours: 72 });
    expect(saved.status).toBe(200);
    const body = refreshSchedule.parse(saved.body);
    expect(body).toMatchObject({ kind: "private", intervalHours: 72, pausedReason: null });
    expect(Date.parse(body.nextDueAt!) - before).toBeGreaterThanOrEqual(72 * 3_600_000);
    expect(schedule(REPO_IDS.ledger, { intervalHours: null }).body).toMatchObject({
      intervalHours: null,
      nextDueAt: null,
    });
    expect(schedule(REPO_IDS.ledger, { intervalHours: 24 }, CHARLES).status).toBe(403);
    expect(schedule(REPO_IDS.widgets, { intervalHours: 24 })).toMatchObject({
      status: 409,
      body: { error: "public_repository" },
    });
    expect(schedule(REPO_IDS.ledger, { intervalHours: 0 })).toMatchObject({
      status: 400,
      refused: true,
    });
  });

  it("finds a Workspace entry by its name, ignoring case, and refuses a name it does not hold", () => {
    const named = (path: string, cookie: string | undefined) =>
      answer("GET", `${ORG_API}/workspace/${path}`, cookie);
    const widgets = { repoId: REPO_IDS.widgets, fullName: "acme/widgets" };
    expect(named("acme/widgets", ADA)).toEqual({ status: 200, body: widgets });
    // The name as the Workspace stores it, however the address spells it; encoded, as sent.
    expect(named("ACME/Widgets", ADA)).toEqual({ status: 200, body: widgets });
    expect(named("acme/wid%67ets", ADA).body).toEqual(widgets);
    expect(named("acme/ledger", CHARLES).body).toEqual({
      repoId: REPO_IDS.ledger,
      fullName: "acme/ledger",
    });
    for (const path of ["acme/missing", "acme/widgets.git", "other/widgets"]) {
      expect(named(path, ADA), path).toEqual(NOT_IN_WORKSPACE);
    }
    // Nora's Workspace holds nothing; Acme's is not hers, and no one's signed out.
    expect(answer("GET", `${NORTHWIND_API}/workspace/acme/widgets`, NORA)).toEqual(
      NOT_IN_WORKSPACE,
    );
    expect(named("acme/widgets", NORA).status).toBe(403);
    expect(named("acme/widgets", undefined).status).toBe(401);
  });

  it("adds acme/widgets from its public wiki to a Workspace that lacks it, until it restarts", async () => {
    expect(addAsNora()).toEqual({ status: 201, body: WIDGETS_ADDED });
    expect(WIDGETS_ADDED.generation).toBeNull();
    // From then on Nora's Workspace holds it: the public wiki, and no Generation of its own.
    expect(answer("GET", `${NORTHWIND_API}/repos`, NORA)).toEqual({
      status: 200,
      body: { repos: [ADDED_WIDGETS] },
    });
    expect(ADDED_WIDGETS.wiki?.scope).toBe("public");
    expect(answer("GET", `${NORTHWIND_API}/workspace/Acme/Widgets`, NORA).body).toEqual({
      repoId: REPO_IDS.widgets,
      fullName: "acme/widgets",
    });
    const repo = `${NORTHWIND_API}/repos/${REPO_IDS.widgets}`;
    expect(answer("GET", `${repo}/wiki/pages/architecture`, NORA)).toMatchObject({
      status: 200,
      body: { page: { slug: "architecture" } },
    });
    expect(answer("GET", `${repo}/generation`, NORA)).toEqual({
      status: 200,
      body: { running: null, lastFinished: null, lastNotice: null },
    });
    // Another of Acme's repositories is still not Nora's.
    expect(answer("GET", `${NORTHWIND_API}/repos/${REPO_IDS.engine}/generation`, NORA).status).toBe(
      404,
    );
    // A re-add is api-service's 200, and adds nothing more; Acme holds it already.
    expect(addAsNora({ ref: "ACME/widgets", generate: false }).status).toBe(200);
    expect(answer("GET", `${NORTHWIND_API}/repos`, NORA).body).toEqual({ repos: [ADDED_WIDGETS] });
    const acme = JSON.stringify({ ref: "acme/widgets", generate: false });
    expect(answer("POST", `${ORG_API}/repos`, ADA, acme)).toEqual({
      status: 200,
      body: WIDGETS_ADDED,
    });
    expect(answer("GET", `${ORG_API}/repos`, ADA).body).toEqual(WORKSPACE);
    // Nora's add is her Organization's alone.
    expect(answer("GET", `/api/orgs/${ASKING_ORG.id}/repos`, BARBARA)).toEqual({
      status: 200,
      body: EMPTY_WORKSPACE,
    });

    // A stub that starts again has forgotten it.
    const stub = await startStubApi(0);
    try {
      expect(await get(stub.port, `${NORTHWIND_API}/workspace/acme/widgets`, NORA)).toBe(404);
      expect(stub.unexpected).toEqual([]);
    } finally {
      await stub.close();
    }
  });

  it("refuses an add from a public wiki it does not serve, and serves no other add", () => {
    expect(addAsNora({ ref: "acme/other", generate: false })).toEqual({
      status: 409,
      body: {
        error: "no_public_wiki",
        message:
          "Clavis serves no public wiki of this repository now. Add it from your Workspace to " +
          "generate its wiki.",
      },
    });
    // An add that starts a Generation is not served; one without a ref is api-service's 400.
    expect(addAsNora({ ref: "acme/widgets" }).unserved).toBe(true);
    expect(addAsNora({ ref: "acme/widgets", generate: true }).unserved).toBe(true);
    expect(addAsNora({ generate: false })).toMatchObject({ status: 400, refused: true });
    expect(answer("GET", `${NORTHWIND_API}/repos`, NORA).body).toEqual(EMPTY_WORKSPACE);
    expect(answer("POST", `${NORTHWIND_API}/repos`, NORA, "not json").unserved).toBe(true);
  });

  it("refuses the add of EXPIRED_SIGN_IN_REF as api-service does when GitHub will not renew a sign-in", () => {
    const refused = {
      status: 401,
      body: {
        error: "github_reauth",
        message: "Your GitHub sign-in has expired. Sign in with GitHub again.",
      },
    };
    const add = (body: unknown) => answer("POST", `${ORG_API}/repos`, ADA, JSON.stringify(body));
    expect(add({ ref: EXPIRED_SIGN_IN_REF })).toEqual(refused);
    expect(add({ ref: EXPIRED_SIGN_IN_REF, generate: false })).toEqual(refused);
  });

  it("sends a signed-in member's GitHub sign-in straight back to its callback, as GitHub does", () => {
    const signIn = (body: unknown, cookie: string | null = ADA) =>
      answer("POST", "/api/auth/sign-in/social", cookie ?? undefined, JSON.stringify(body));
    expect(
      signIn({
        provider: "github",
        callbackURL: "/workspace",
        errorCallbackURL: "/sign-in?next=%2Fworkspace",
      }),
    ).toEqual({ status: 200, body: { url: "/workspace", redirect: true } });
    expect(signIn({ provider: "google", callbackURL: "/workspace" })).toMatchObject({
      status: 400,
      refused: true,
    });
    expect(signIn({ provider: "github", callbackURL: "https://evil.example/" })).toMatchObject({
      status: 400,
      refused: true,
    });
    // A visitor's sign-in is not served.
    expect(signIn({ provider: "github", callbackURL: "/workspace" }, null).unserved).toBe(true);
  });

  it("answers a route it does not serve as api-service's 404, marked unserved", () => {
    expect(answer("GET", "/api/elsewhere", ADA)).toEqual({
      status: 404,
      body: { error: "not_found" },
      unserved: true,
    });
    expect(answer("POST", `${ORG_API}/repos`, ADA).unserved).toBe(true);
    expect(answer("POST", `${ORG_API}/leave`, ADA).unserved).toBe(true);
  });

  it("does not mark a 404 it answers on purpose, for something that does not exist", () => {
    const deliberate = [
      // A wiki not generated yet, and one still generating.
      `${ORG_API}/repos/${REPO_IDS.ledger}/wiki`,
      `${ORG_API}/repos/${REPO_IDS.engine}/wiki/pages/overview`,
      // A page the wiki does not have, in both views.
      `${ORG_API}/repos/${REPO_IDS.widgets}/wiki/pages/nope`,
      "/api/public/wiki/acme/widgets/pages/nope",
      // A repository the Workspace does not have, and one with no public wiki.
      `${ORG_API}/repos/${MISSING_REPO}/generation`,
      `${ORG_API}/repos/${MISSING_REPO}/wiki`,
      "/api/public/wiki/acme/ledger",
    ];
    for (const path of deliberate) {
      expect(answer("GET", path, ADA), path).toEqual({
        status: 404,
        body: { error: "not_found" },
      });
    }
  });

  it("records only what it does not serve, and answers 500 when answering throws", async () => {
    const stub = await startStubApi(0);
    try {
      expect(await get(stub.port, `${ORG_API}/repos/${REPO_IDS.ledger}/wiki`, ADA)).toBe(404);
      expect(await get(stub.port, `${ORG_API}/repos`, ADA)).toBe(200);
      expect(stub.unexpected).toEqual([]);

      expect(await get(stub.port, "/api/elsewhere", ADA)).toBe(404);
      // "//" is no path the URL parser accepts: answer throws on it.
      expect(await get(stub.port, "//")).toBe(500);
      expect(stub.unexpected).toEqual(["GET /api/elsewhere", "GET // (500: Invalid URL)"]);
    } finally {
      await stub.close();
    }
  });
});

describe("the browser tests' stub chat service", () => {
  const ask = (text: string) =>
    answerChat(
      "POST",
      `${CHAT_API}/${CHAT_SESSION_IDS.started}/messages`,
      ADA,
      JSON.stringify({ text }),
    );

  it("answers the chat routes to a signed-in member of the Organization only", () => {
    expect(answerChat("GET", CHAT_API, undefined)).toEqual({
      status: 401,
      body: { error: "unauthenticated" },
    });
    expect(
      answerChat("GET", `/api/orgs/org_other/repos/${REPO_IDS.widgets}/chat/sessions`, ADA).status,
    ).toBe(403);
    for (const list of ["sessions", "shared"]) {
      expect(
        answerChat("GET", `${ORG_API}/repos/${MISSING_REPO}/chat/${list}`, ADA),
        list,
      ).toMatchObject({ status: 404, body: { error: "not_in_workspace" } });
    }
  });

  it("lists the chat Charles shared, opens it, and answers its author's share", () => {
    const base = `${ORG_API}/repos/${REPO_IDS.widgets}/chat`;
    expect(answerChat("GET", `${base}/shared`, ADA)).toEqual({ status: 200, body: SHARED_LIST });
    expect(answerChat("GET", `${base}/shared?limit=1`, ADA)).toMatchObject({
      status: 200,
      body: { sessions: [SHARED_LIST.sessions[0]], nextCursor: "1" },
    });
    // The service leaves a reader's own chats out: Charles reads Ada's and the former member's.
    expect(answerChat("GET", `${base}/shared`, CHARLES)).toEqual({
      status: 200,
      body: SHARED_LIST_CHARLES,
    });
    expect(SHARED_LIST_CHARLES.sessions.map((chat) => chat.sessionId)).toEqual([
      CHAT_SESSION_IDS.long,
      CHAT_SESSION_IDS.former,
    ]);
    expect(answerChat("GET", `${base}/shared?limit=0`, ADA)).toMatchObject({
      status: 400,
      body: { error: "invalid_query" },
    });
    expect(answerChat("GET", `${base}/sessions/${CHAT_SESSION_IDS.shared}`, ADA)).toMatchObject({
      status: 200,
      body: { session: { author: { name: "Charles Babbage", you: false } } },
    });
    const sharing = (id: string, body: string) =>
      answerChat("PUT", `${base}/sessions/${id}/sharing`, ADA, body);
    expect(sharing(CHAT_SESSION_IDS.routing, JSON.stringify({ shared: true }))).toEqual({
      status: 200,
      body: ROUTING_SHARED,
    });
    // Any of Ada's chats, and { shared: false } makes it private.
    expect(sharing(CHAT_SESSION_IDS.long, JSON.stringify({ shared: false }))).toMatchObject({
      status: 200,
      body: { sessionId: CHAT_SESSION_IDS.long, sharedAt: null },
    });
    expect(sharing(CHAT_SESSION_IDS.routing, JSON.stringify({ shared: "yes" }))).toMatchObject({
      status: 400,
      body: { error: "invalid_body" },
    });
    // A chat already shared keeps the day it was first shared.
    expect(sharing(CHAT_SESSION_IDS.long, JSON.stringify({ shared: true }))).toMatchObject({
      body: { sharedAt: "2026-11-12T15:00:00.000Z" },
    });
    // Charles's chat, which Ada reads, is not hers to share.
    expect(sharing(CHAT_SESSION_IDS.shared, JSON.stringify({ shared: true }))).toMatchObject({
      status: 404,
      body: { error: "no_session" },
    });
    expect(answerChat("POST", `${base}/shared`, ADA)).toMatchObject({ unserved: true });
  });

  it("has nothing for the new Organization, whose Workspace holds no repository", () => {
    const empty = `/api/orgs/${EMPTY_ORG.id}/repos/${REPO_IDS.widgets}/chat/sessions`;
    for (const method of ["GET", "POST"]) {
      expect(answerChat(method, empty, NORA), method).toMatchObject({
        status: 404,
        body: { error: "not_in_workspace" },
      });
    }
    expect(answerChat("GET", empty.replace("/sessions", "/shared"), NORA)).toMatchObject({
      status: 404,
      body: { error: "not_in_workspace" },
    });
    const session = `${empty}/${CHAT_SESSION_IDS.routing}`;
    expect(answerChat("GET", session, NORA)).toMatchObject({
      status: 404,
      body: { error: "no_session" },
    });
    expect(
      answerChat("POST", `${session}/messages`, NORA, JSON.stringify({ text: NEW_QUESTION })),
    ).toMatchObject({ status: 404, body: { error: "no_session" } });
    // Ada belongs to Acme alone: Northwind's routes are not hers.
    expect(answerChat("GET", empty, ADA).status).toBe(403);
  });

  it("lists the member's sessions, starts one and reads one", () => {
    expect(answerChat("GET", CHAT_API, ADA)).toEqual({ status: 200, body: CHAT_LIST });
    // A page at a time, as the chat service pages the list; a bad page is refused.
    expect(answerChat("GET", `${CHAT_API}?limit=1`, ADA)).toEqual({
      status: 200,
      body: { ...CHAT_LIST, sessions: CHAT_LIST.sessions.slice(0, 1), nextCursor: "1" },
    });
    expect(answerChat("GET", `${CHAT_API}?limit=1&cursor=1`, ADA)).toEqual({
      status: 200,
      body: { ...CHAT_LIST, sessions: CHAT_LIST.sessions.slice(1), nextCursor: null },
    });
    for (const query of ["limit=0", "limit=51", "limit=two", "cursor=", "cursor=abc"]) {
      expect(answerChat("GET", `${CHAT_API}?${query}`, ADA)).toMatchObject({
        status: 400,
        body: { error: "invalid_query" },
      });
    }
    // The shape is checked before the repository, a cursor it cannot decode after.
    const missing = `${ORG_API}/repos/${MISSING_REPO}/chat/sessions`;
    expect(answerChat("GET", `${missing}?limit=0`, ADA)).toMatchObject({
      status: 400,
      body: { error: "invalid_query" },
    });
    expect(answerChat("GET", `${missing}?cursor=abc`, ADA)).toMatchObject({
      status: 404,
      body: { error: "not_in_workspace" },
    });
    // In the Workspace, a cursor that is not a page's nextCursor is refused.
    for (const list of ["sessions", "shared"]) {
      expect(
        answerChat("GET", `${ORG_API}/repos/${REPO_IDS.widgets}/chat/${list}?cursor=abc`, ADA),
        list,
      ).toMatchObject({ status: 400, body: { error: "invalid_query" } });
    }
    expect(answerChat("POST", CHAT_API, ADA)).toEqual({ status: 201, body: CHAT_STARTED });
    expect(answerChat("GET", `${CHAT_API}/${CHAT_SESSION_IDS.routing}`, ADA)).toMatchObject({
      status: 200,
      body: {
        session: { sessionId: CHAT_SESSION_IDS.routing },
        messages: [{ role: "user" }, { role: "assistant" }],
      },
    });
    expect(answerChat("GET", `${CHAT_API}/${CHAT_SESSION_IDS.started}`, ADA)).toMatchObject({
      status: 200,
      body: { session: { title: null }, messages: [] },
    });
    const long = answerChat("GET", `${CHAT_API}/${CHAT_SESSION_IDS.long}`, ADA);
    expect(long).toMatchObject({ status: 200, body: { session: { title: LONG_EXCHANGES[0][0] } } });
    const { messages } = (long as { body: { messages: unknown[] } }).body;
    expect(messages).toHaveLength(LONG_EXCHANGES.length * 2);
    expect(
      answerChat("GET", `${CHAT_API}/c4a1e2f3-6b7d-4e8f-9a0b-1c2d3e4f5a69`, ADA),
    ).toMatchObject({ status: 404, body: { error: "no_session" } });
  });

  it("has no chat for a repository that serves no wiki, and cannot start one there", () => {
    const engine = `${ORG_API}/repos/${REPO_IDS.engine}/chat/sessions`;
    expect(answerChat("GET", engine, ADA)).toEqual({ status: 200, body: NO_CHATS });
    expect(answerChat("POST", engine, ADA)).toMatchObject({
      status: 409,
      body: { error: "no_wiki" },
    });
  });

  it("has the asker's chat on acme/widgets once their Organization added it", () => {
    const sessions = `${NORTHWIND_API}/repos/${REPO_IDS.widgets}/chat/sessions`;
    expect(answerChat("POST", sessions, NORA)).toMatchObject({
      status: 404,
      body: { error: "not_in_workspace" },
    });
    expect(addAsNora().status).toBe(201);

    const asked = askedChat("nora");
    expect(asked.session.author).toEqual({ name: "Nora Northwind", you: true, former: false });
    expect(asked.session.sessionId).toBe(CHAT_SESSION_IDS.asked);
    expect(answerChat("GET", sessions, NORA)).toEqual({ status: 200, body: ASKED_LIST });
    expect(answerChat("GET", sessions.replace("/sessions", "/shared"), NORA)).toEqual({
      status: 200,
      body: ASKED_LIST,
    });
    expect(answerChat("POST", sessions, NORA)).toEqual({ status: 201, body: asked.session });
    expect(answerChat("GET", `${sessions}/${CHAT_SESSION_IDS.asked}`, NORA)).toEqual({
      status: 200,
      body: asked,
    });
    // Acme's chats are not Northwind's.
    expect(answerChat("GET", `${sessions}/${CHAT_SESSION_IDS.routing}`, NORA)).toMatchObject({
      status: 404,
      body: { error: "no_session" },
    });
    const answered = answerChat(
      "POST",
      `${sessions}/${CHAT_SESSION_IDS.asked}/messages`,
      NORA,
      JSON.stringify({ text: NEW_QUESTION }),
    );
    if (!("stream" in answered)) throw new Error("expected an answer");
    expect(answered.stream.map((chunk) => chunk.type)).toEqual(
      answerTypes(ANSWER_DELTAS.length, READ_STEPS.length),
    );
    // Another of Acme's repositories is still outside Nora's Workspace.
    expect(
      answerChat("GET", `${NORTHWIND_API}/repos/${REPO_IDS.engine}/chat/sessions`, NORA),
    ).toMatchObject({ status: 404, body: { error: "not_in_workspace" } });
  });

  it("streams an answer, a slow one to SLOW_QUESTION, and refuses an empty question", async () => {
    const quick = ask(NEW_QUESTION);
    const slow = ask(SLOW_QUESTION);
    const stepped = ask(STEPS_QUESTION);
    if (!("stream" in quick) || !("stream" in slow) || !("stream" in stepped)) {
      throw new Error("expected three answers");
    }
    expect(quick.stream.map((chunk) => chunk.type)).toEqual(
      answerTypes(ANSWER_DELTAS.length, READ_STEPS.length),
    );
    // What the agent read, after the two opening parts, every one transient.
    expect(quick.stream.slice(3, 3 + READ_STEPS.length)).toEqual(
      READ_STEPS.map((data) => ({ type: "data-status", data, transient: true })),
    );
    // The same answer, slow enough to watch each step: a step shows for one chunk, and half a
    // second leaves a browser test time to see it on a loaded machine.
    expect(stepped.stream).toEqual(quick.stream);
    expect(stepped.everyMs).toBeGreaterThanOrEqual(500);
    // The slow answer as useChat reads it: every chunk the AI SDK's, in the service's order.
    const read = await readAnswer(eventsOf(slow));
    expect(read.chunks.map((chunk) => chunk.type)).toEqual(answerTypes(40));
    expect(read.message ? messageText(read.message) : null).toBe(SLOW_DELTA.repeat(40));
    expect(read.message?.metadata).toEqual(ANSWER_METADATA);
    expect(quick.stream.slice(1, 3)).toEqual([
      { type: "data-status", data: STATUS_PREPARING, transient: true },
      { type: "data-status", data: STATUS_ANSWERING, transient: true },
    ]);
    expect(quick.stream.at(-1)).toEqual({
      type: "finish",
      finishReason: "tool-calls",
      messageMetadata: ANSWER_METADATA,
    });
    // Long enough to be stopped by hand in a browser test.
    expect(slow.everyMs * slow.stream.length).toBeGreaterThan(5_000);
    expect(ask("   ")).toMatchObject({ status: 400, body: { error: "invalid_body" } });
    expect(
      answerChat("POST", `${CHAT_API}/${CHAT_SESSION_IDS.started}/messages`, ADA, "not json"),
    ).toMatchObject({ status: 400, body: { error: "invalid_body" } });
    expect(
      answerChat("POST", `${CHAT_API}/c4a1e2f3-6b7d-4e8f-9a0b-1c2d3e4f5a69/messages`, ADA, "{}"),
    ).toMatchObject({ status: 404, body: { error: "no_session" } });
  });

  it("marks a route it does not serve", () => {
    const session = `${CHAT_API}/${CHAT_SESSION_IDS.routing}`;
    expect(answerChat("DELETE", session, ADA)).toMatchObject({ unserved: true });
    expect(answerChat("GET", `${session}/messages`, ADA)).toMatchObject({ unserved: true });
    const elsewhere = `${ORG_API}/repos/${REPO_IDS.widgets}/chat/elsewhere`;
    expect(answerChat("GET", elsewhere, ADA)).toMatchObject({ unserved: true });
  });

  it("streams over HTTP as the chat service does, and the AI SDK reads it back whole", async () => {
    const stub = await startStubChat(0);
    try {
      const path = `${CHAT_API}/${CHAT_SESSION_IDS.started}/messages`;
      const reply = await send(stub.port, "POST", path, {
        cookie: ADA,
        body: JSON.stringify({ text: NEW_QUESTION }),
      });
      expect(reply.status).toBe(200);
      for (const [name, value] of Object.entries(CHAT_STREAM_HEADERS)) {
        expect(reply.headers[name], name).toBe(value);
      }
      expect(reply.body.endsWith("data: [DONE]\n\n")).toBe(true);

      // The events as useChat's transport parses them, then the message it builds from them.
      const { chunks, message } = await readAnswer(reply.body);
      expect(chunks.map((chunk) => chunk.type)).toEqual(
        answerTypes(ANSWER_DELTAS.length, READ_STEPS.length),
      );
      expect(message ? messageText(message) : null).toBe(ANSWER_DELTAS.join(""));
      expect(message?.metadata).toEqual(ANSWER_METADATA);
      expect(stub.unexpected).toEqual([]);

      const elsewhere = `${ORG_API}/repos/${REPO_IDS.widgets}/chat/elsewhere`;
      expect(await get(stub.port, elsewhere, ADA)).toBe(404);
      // "//" is no path the URL parser accepts: answerChat throws on it.
      expect(await get(stub.port, "//")).toBe(500);
      expect(stub.unexpected).toEqual([`GET ${elsewhere}`, "GET // (500: Invalid URL)"]);
    } finally {
      await stub.close();
    }
  });
});
