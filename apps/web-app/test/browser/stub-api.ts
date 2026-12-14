import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  invitationInput,
  refreshScheduleInput,
  type RefreshSchedule,
  type WorkspaceRepoList,
} from "@clavis/shared";
import {
  ACCOUNTS,
  ADDED_WIDGETS,
  ASKING_ORG,
  DELETED_ORG,
  DELETED_ORG_INVENTORY,
  EMPTY_INVENTORY,
  EMPTY_ORG,
  EMPTY_WORKSPACE,
  INSTALL_URL,
  INVENTORY,
  LLM_CONFIG,
  LLM_CONFIG_MEMBER,
  NOTIFICATIONS,
  NO_NOTIFICATIONS,
  ORG,
  OWN_ORG,
  PERSONAS,
  REVIEWS,
  SESSION_COOKIE,
  WIDGETS_ADDED,
  WIKI,
  WORKSPACE,
  createdInvitation,
  membersOf,
  publicWikis,
  sessionOf,
  wikiPage,
  type Persona,
} from "./fixtures";

/**
 * A status and a JSON body. `unserved` marks a route the stub does not serve, as opposed to a
 * 404 it answers on purpose for something that does not exist (a wiki not generated yet).
 */
export interface StubAnswer {
  status: number;
  body: unknown;
  unserved?: true;
  /** A request api-service would refuse with a 400: the web-app must never send one. */
  refused?: true;
}

/** How long a stub keeps an idle connection open: longer than any run. */
const IDLE_SOCKET_MS = 10 * 60_000;

/**
 * Keeps the stub's idle keep-alive connections open for the whole run. Next's rewrite proxy
 * keeps idle sockets to an upstream with no timeout of its own and reuses them, so with Node's
 * default (about 5 s) a request can be written to a socket the stub is closing, and the proxy
 * answers ECONNRESET. The web-app has no setting for that; the real services' keep-alive is
 * api-service's own matter. An idle connection is not held to headersTimeout, which applies
 * only while a request is being read.
 */
export function keepIdleSockets(server: Server): void {
  server.keepAliveTimeout = IDLE_SOCKET_MS;
}

/** A request's body as JSON, or undefined when it is not JSON. */
function parseJson(body: string): unknown {
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return undefined;
  }
}

const ok = (body: unknown): StubAnswer => ({ status: 200, body });
const NOT_FOUND: StubAnswer = { status: 404, body: { error: "not_found" } };
const UNSERVED: StubAnswer = { ...NOT_FOUND, unserved: true };
const REFUSED: StubAnswer = {
  status: 400,
  body: { error: "invalid_query", message: "The listing's query is not one api-service accepts." },
  refused: true,
};

/**
 * api-service's refusals of the Organization and account routes: its status and its sentence
 * (src/http/organizations.ts ORGANIZATION_REFUSAL).
 */
const REFUSALS = {
  invalid_body: { status: 400, message: "The request's body is not one this route takes." },
  forbidden_role: { status: 403, message: "Only an admin of this Organization can do this." },
  no_invitation: { status: 404, message: "There is no such invitation." },
} as const;

function refusal(code: keyof typeof REFUSALS): StubAnswer {
  const { status, message } = REFUSALS[code];
  return { status, body: { error: code, message } };
}

/** What the stub holds of each Organization it models: its Workspace, notifications and inventory. */
const ORGANIZATIONS: Record<
  string,
  { workspace: WorkspaceRepoList; notifications: unknown; inventory: unknown } | undefined
> = {
  [ORG.id]: { workspace: WORKSPACE, notifications: NOTIFICATIONS, inventory: INVENTORY },
  [EMPTY_ORG.id]: {
    workspace: EMPTY_WORKSPACE,
    notifications: NO_NOTIFICATIONS,
    inventory: EMPTY_INVENTORY,
  },
  [OWN_ORG.id]: {
    workspace: EMPTY_WORKSPACE,
    notifications: NO_NOTIFICATIONS,
    inventory: EMPTY_INVENTORY,
  },
  [DELETED_ORG.id]: {
    workspace: WORKSPACE,
    notifications: NO_NOTIFICATIONS,
    inventory: DELETED_ORG_INVENTORY,
  },
  [ASKING_ORG.id]: {
    workspace: EMPTY_WORKSPACE,
    notifications: NO_NOTIFICATIONS,
    inventory: EMPTY_INVENTORY,
  },
};

/**
 * The Organizations whose Workspace gained acme/widgets from its public wiki (an add with
 * `generate: false`) since the stub started. Their Workspace list, its entry by name and the
 * repository's routes answer for it from then on, and so do the stub chat service's.
 */
const addedWidgets = new Set<string>();

/** Whether the Organization `orgId` added acme/widgets from its public wiki. */
export function addedFromPublicWiki(orgId: string): boolean {
  return addedWidgets.has(orgId);
}

/** Forgets every add: the Workspaces are fixtures.ts's again, as when the stub starts. */
export function forgetAdds(): void {
  addedWidgets.clear();
}

/** The Organization's Workspace as it is now: its fixture's, then what it added since. */
function workspaceOf(orgId: string, fixture: WorkspaceRepoList): WorkspaceRepoList {
  return addedWidgets.has(orgId) ? { repos: [...fixture.repos, ADDED_WIDGETS] } : fixture;
}

/** api-service's 404 for a name the Workspace does not hold (src/http/app.ts). */
const NOT_IN_WORKSPACE: StubAnswer = {
  status: 404,
  body: {
    error: "not_in_workspace",
    message: "This repository is not in this organization's workspace. Add it first.",
  },
};

/** api-service's refusal of an add without a Generation, for a repository with no public wiki. */
const NO_PUBLIC_WIKI: StubAnswer = {
  status: 409,
  body: {
    error: "no_public_wiki",
    message:
      "Clavis serves no public wiki of this repository now. Add it from your Workspace to " +
      "generate its wiki.",
  },
};

/** A path segment as Hono's router gives it, decoded; null for one it cannot decode. */
function decoded(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

/**
 * The Workspace entry named `owner`/`name` (its encoded path segments), as api-service finds it:
 * the names compared without case, the one added last among several.
 */
function entryByName(workspace: WorkspaceRepoList, owner: string, name: string): StubAnswer {
  const [wantOwner, wantName] = [decoded(owner), decoded(name)];
  if (wantOwner === null || wantName === null) return NOT_IN_WORKSPACE;
  const wanted = `${wantOwner}/${wantName}`.toLowerCase();
  const entry = workspace.repos.findLast((repo) => repo.fullName.toLowerCase() === wanted);
  return entry ? ok({ repoId: entry.repoId, fullName: entry.fullName }) : NOT_IN_WORKSPACE;
}

/**
 * The add the web-app sends from a public wiki, `{ ref, generate: false }`: it links a repository
 * whose public wiki Clavis serves (acme/widgets alone, here) and starts no Generation. 201 when
 * the repository is new to the Workspace, 200 for a re-add, as api-service answers; 409 for any
 * other repository. An add that starts a Generation is not served.
 */
function addFromPublicWiki(orgId: string, workspace: WorkspaceRepoList, body: string): StubAnswer {
  const input = parseJson(body) as { ref?: unknown; generate?: unknown } | null | undefined;
  if (input?.generate !== false) return UNSERVED;
  if (typeof input.ref !== "string" || input.ref === "") {
    return { status: 400, body: { error: "missing ref" }, refused: true };
  }
  if (input.ref.toLowerCase() !== WIKI.repo.fullName) return NO_PUBLIC_WIKI;
  const held = workspace.repos.some((repo) => repo.repoId === WIDGETS_ADDED.repoId);
  if (!held) addedWidgets.add(orgId);
  return { status: held ? 200 : 201, body: WIDGETS_ADDED };
}

/** The words whose public listing the stub fails with a 500, on purpose. */
export const FAILING_SEARCH = "stub-fails";

/**
 * The repository whose add the stub refuses as api-service does when a read needed the member's
 * GitHub sign-in and GitHub would not renew it.
 */
export const EXPIRED_SIGN_IN_REF = "acme/expired-sign-in";

const GITHUB_SIGN_IN_EXPIRED: StubAnswer = {
  status: 401,
  body: {
    error: "github_reauth",
    message: "Your GitHub sign-in has expired. Sign in with GitHub again.",
  },
};

/**
 * Better Auth's GitHub sign-in (`POST /api/auth/sign-in/social`) for a member already signed
 * in. Its answer names where to send the browser: GitHub's authorization page, which sends an
 * account that already authorized the login App straight back to `callbackURL`. The stub
 * answers that end of the round trip, `callbackURL` itself.
 */
function signInWithGithub(body: string): StubAnswer {
  const input = parseJson(body) as { provider?: unknown; callbackURL?: unknown } | null;
  const callback = input?.callbackURL;
  if (input?.provider !== "github" || typeof callback !== "string" || !callback.startsWith("/")) {
    return { status: 400, body: { error: "invalid_sign_in" }, refused: true };
  }
  return ok({ url: callback, redirect: true });
}

/** The `ref` of an add's body, when it has one. */
function refOf(body: string): unknown {
  return (parseJson(body) as { ref?: unknown } | null | undefined)?.ref;
}

const PUBLIC_WIKI = /^\/api\/public\/wiki\/([^/]+\/[^/]+)(?:\/pages\/([a-z0-9-]+))?$/i;
const INVITATION_ROUTE = /^\/api\/account\/invitations\/([^/]+)$/;

const ORG_ROUTE = /^\/api\/orgs\/([^/]+)\/(.+)$/;
const REPO_ROUTE = /^repos\/([^/]+)\/(generation|wiki)(?:\/pages\/([a-z0-9-]+))?$/;
const WORKSPACE_ENTRY_ROUTE = /^workspace\/([^/]+)\/([^/]+)$/;
const SCHEDULE_ROUTE = /^repos\/([^/]+)\/refresh-schedule$/;

/** api-service's 409 for a schedule of a public repository, which is Clavis's own. */
const PUBLIC_SCHEDULE: StubAnswer = {
  status: 409,
  body: {
    error: "public_repository",
    message: "Clavis checks a public repository for new commits itself, every 7 days.",
  },
};

/**
 * A private repository's schedule as api-service's PUT answers it: first due one interval from
 * now, or at once when it resumes a pause. The stub keeps nothing: the Workspace list shows the
 * fixture's schedule again on the next read.
 */
function setSchedule(
  workspace: WorkspaceRepoList,
  repoId: string,
  admin: boolean,
  body: string,
): StubAnswer {
  if (!admin) return refusal("forbidden_role");
  const input = refreshScheduleInput.safeParse(parseJson(body));
  if (!input.success) return { ...refusal("invalid_body"), refused: true };
  const entry = workspace.repos.find((held) => held.repoId === repoId);
  if (!entry) return NOT_IN_WORKSPACE;
  const current = entry.refreshSchedule;
  if (current.kind === "public") return PUBLIC_SCHEDULE;
  const { intervalHours } = input.data;
  const now = Date.now();
  const due =
    intervalHours === null
      ? null
      : new Date(current.pausedReason === null ? now + intervalHours * 3_600_000 : now);
  const saved: RefreshSchedule = {
    ...current,
    intervalHours,
    nextDueAt: due?.toISOString() ?? null,
    pausedReason: null,
  };
  return ok(saved);
}

/**
 * Who a request is from: the persona its session cookie names (`<persona>.signature`), Ada for
 * any other value, or null without the cookie.
 */
export function personaOf(cookie: string | undefined): Persona | null {
  const pair = (cookie ?? "").split(/;\s*/).find((entry) => entry.startsWith(`${SESSION_COOKIE}=`));
  if (pair === undefined) return null;
  const named = pair.slice(SESSION_COOKIE.length + 1).split(".")[0];
  return (PERSONAS as readonly string[]).includes(named ?? "") ? (named as Persona) : "ada";
}

/**
 * api-service as the pages under test reach it, by a Server Component (with the reader's
 * cookie) or by the browser through the rewrite: Better Auth's session, the account (its one
 * Organization and its invitations), the public listing, the Workspace, the wikis, the
 * notifications, the members and what deleting would delete, for each persona of fixtures.ts:
 * the session cookie's value names who is signed in, and a Workspace entry by its name. A wiki,
 * a page, a status or a name that does not exist is api-service's 404; a route the stub does not
 * serve is a 404 marked `unserved`; a listing query api-service refuses is its 400, marked
 * `refused`. A search for FAILING_SEARCH answers a 500 on purpose, which is not recorded as
 * unexpected. The writes it serves are set-active, an invitation from Acme's admin, the add
 * of acme/widgets from its public wiki, which the stub keeps until it restarts, and a private
 * repository's refresh schedule, which it does not keep; it parses their `body` as api-service
 * does.
 */
export function answer(
  method: string,
  url: string,
  cookie: string | undefined,
  body = "",
): StubAnswer {
  const { pathname: path, searchParams } = new URL(url, "http://stub");
  const persona = personaOf(cookie);

  if (method === "GET" && path === "/api/auth/get-session") {
    return ok(persona ? sessionOf(persona) : null);
  }

  if (method === "GET" && path === "/api/public/wikis") {
    // A search for these words fails on purpose, to show the listing's error page.
    if (searchParams.get("q") === FAILING_SEARCH) {
      return { status: 500, body: { error: "stub_failed" } };
    }
    const list = publicWikis(searchParams);
    return list ? ok(list) : REFUSED;
  }

  const publicWiki = PUBLIC_WIKI.exec(path);
  if (method === "GET" && publicWiki) {
    const [, fullName, slug] = publicWiki;
    // Only acme/widgets is public; any other repository has no public wiki.
    if (fullName !== WIKI.repo.fullName) return NOT_FOUND;
    if (slug === undefined) return ok(WIKI);
    const page = wikiPage(slug);
    return page ? ok(page) : NOT_FOUND;
  }

  const authenticated =
    path.startsWith("/api/auth/organization/") ||
    path.startsWith("/api/orgs/") ||
    path.startsWith("/api/account");
  if (authenticated && !persona) return { status: 401, body: { error: "unauthenticated" } };
  if (!persona) return UNSERVED;
  const account = ACCOUNTS[persona];
  if (method === "POST" && path === "/api/auth/sign-in/social") return signInWithGithub(body);
  if (method === "POST" && path === "/api/auth/organization/set-active") {
    return account.organization ? ok({ id: account.organization.id }) : UNSERVED;
  }
  if (method === "GET" && path === "/api/account") return ok(account);
  const invitation = INVITATION_ROUTE.exec(path);
  if (method === "GET" && invitation) {
    const review = REVIEWS[persona];
    return invitation[1] === review?.invitation.id ? ok(review) : refusal("no_invitation");
  }

  const org = ORG_ROUTE.exec(path);
  if (org) {
    const [, orgId, rest = ""] = org;
    // Another Organization than the persona's, and an unknown one, look the same (orgContext).
    const { organization } = account;
    if (!organization || orgId !== organization.id) {
      return { status: 403, body: { error: "forbidden" } };
    }
    const admin = organization.role === "admin";
    const modelled = ORGANIZATIONS[orgId];
    // The Organizations the invitations come from have no notification; nothing else of theirs is
    // modelled, so a page that reads more fails the run.
    if (!modelled)
      return rest === "notifications" && method === "GET" ? ok(NO_NOTIFICATIONS) : UNSERVED;
    const workspace = workspaceOf(orgId, modelled.workspace);
    if (method === "POST" && rest === "invitations" && admin && orgId === ORG.id) {
      const input = invitationInput.safeParse(parseJson(body));
      if (!input.success) return { ...refusal("invalid_body"), refused: true };
      return { status: 201, body: createdInvitation(input.data, new Date().toISOString()) };
    }
    const schedule = SCHEDULE_ROUTE.exec(rest);
    if (method === "PUT" && schedule) return setSchedule(workspace, schedule[1] ?? "", admin, body);
    if (method === "POST" && rest === "repos") {
      if (refOf(body) === EXPIRED_SIGN_IN_REF) return GITHUB_SIGN_IN_EXPIRED;
      return addFromPublicWiki(orgId, workspace, body);
    }
    if (method !== "GET") return UNSERVED;
    if (rest === "members" && orgId === ORG.id) {
      return ok(membersOf(persona === "charles" ? "charles" : "ada"));
    }
    if (rest === "deletion") {
      if (!admin) return refusal("forbidden_role");
      return ok(modelled.inventory);
    }
    if (rest === "repos") return ok(workspace);
    const named = WORKSPACE_ENTRY_ROUTE.exec(rest);
    if (named) return entryByName(workspace, named[1] ?? "", named[2] ?? "");
    if (rest === "github/install-url") {
      return admin ? ok(INSTALL_URL) : refusal("forbidden_role");
    }
    if (rest === "notifications") return ok(modelled.notifications);
    if (rest === "llm-config") return ok(admin ? LLM_CONFIG : LLM_CONFIG_MEMBER);
    const repo = REPO_ROUTE.exec(rest);
    if (repo) {
      const [, repoId = "", kind, slug] = repo;
      const entry = workspace.repos.find((held) => held.repoId === repoId);
      if (!entry) return NOT_FOUND;
      if (kind === "generation") return ok(entry.generation);
      if (repoId !== WIKI.repo.repoId) return NOT_FOUND;
      if (slug === undefined) return ok(WIKI);
      const page = wikiPage(slug);
      return page ? ok(page) : NOT_FOUND;
    }
  }
  return UNSERVED;
}

/**
 * The stub on 127.0.0.1:`port` (0 picks a free one, given back as `port`). Every request for a
 * route it does not serve, and every request `answer` threw on (answered 500), is kept in
 * `unexpected`, so a page that starts calling a new route fails the run instead of rendering an
 * error quietly.
 */
export async function startStubApi(port: number) {
  forgetAdds();
  const unexpected: string[] = [];
  const server = createServer((request, response) => {
    const method = request.method ?? "GET";
    const url = request.url ?? "/";
    const body: Buffer[] = [];
    request.on("data", (chunk: Buffer) => body.push(chunk));
    request.on("end", () => {
      let result: StubAnswer;
      try {
        result = answer(method, url, request.headers.cookie, Buffer.concat(body).toString("utf8"));
        if (result.unserved) unexpected.push(`${method} ${url}`);
        if (result.refused) unexpected.push(`${method} ${url} (400)`);
      } catch (error) {
        // A throw here would crash Playwright's runner, which hosts the stub.
        const message = error instanceof Error ? error.message : String(error);
        unexpected.push(`${method} ${url} (500: ${message})`);
        result = { status: 500, body: { error: "stub_failed" } };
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
