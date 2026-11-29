import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { GitCommandError } from "../src/clone/git.js";
import { createRepoCache, type CheckoutRequest, type RepoCache } from "../src/clone/repo-cache.js";
import { withOrgContext, type Db } from "../src/db/client.js";
import { chatSessions, repos, wikiRevisions, workspaceRepos } from "../src/db/schema.js";
import type { GithubClient, GithubRepoMetadata } from "../src/github/client.js";
import { recordInstallation } from "../src/github/installations.js";
import { saveOrgLlmConfig } from "../src/llm/org-config.js";
import type { StoredSession } from "../src/qa/sessions.js";
import { startChatSession, type ChatStartDeps, type ChatStartResult } from "../src/qa/start.js";
import { createRepoWithHistory } from "./helpers/git-fixture.js";
import { startGitHttpServer, type GitHttpServer } from "./helpers/git-http-server.js";
import { resetTestDb, seedOrganizations, seedUser, setupTestDb } from "./helpers/test-db.js";
import { quarantinePublicRevisions } from "../src/wiki/store.js";
import { publishWiki } from "./helpers/wiki-fixture.js";

/** Installation inst-a (GitHub account acme); an LLM Configuration. */
const ORG_A = "org_chat_start_a";
/** Installation inst-b (GitHub account beta); no LLM Configuration. */
const ORG_B = "org_chat_start_b";
const USER = "user_chat_start";
/** Chat start never decrypts a key, so any 32-byte sealing key serves to save one. */
const SEALING_KEY = Buffer.alloc(32, 7);
/** A commit no fixture repository has: a wiki whose history was rewritten away. */
const GONE_SHA = "0123456789abcdef0123456789abcdef01234567";

let db: Db;
let closeDb: () => Promise<void>;
let scratch: string;
let cache: RepoCache;
let gitServer: GitHttpServer;
/** Stands in for github.com while it is down: every git request answers 503. */
let outage: Server;
let outageUrl: string;

/** Every repository on this fake GitHub, by full name. */
const world = new Map<string, GithubRepoMetadata>();
/** The repositories each installation was granted. */
const grants = new Map<string, Set<string>>([
  ["inst-a", new Set()],
  ["inst-b", new Set()],
]);
/** The GitHub account each installation belongs to. */
const logins = new Map([
  ["inst-a", "acme"],
  ["inst-b", "beta"],
]);
/** fullName -> the git URL standing in for https://github.com/<fullName>.git. */
const remotes = new Map<string, string>();
/** Fixture repositories this file created, removed after the last test. */
const fixtureDirs: string[] = [];
/** Installation ids a token was minted for, in order. */
const minted: string[] = [];
/** Every ensureCheckout chat start began, with its promise, which nothing else awaits. */
const prewarms: Array<{ request: CheckoutRequest; done: Promise<string> }> = [];

const tokenOf = (installationId: string) => `ghs_${installationId}`;

function granted(installationId: string, fullName: string): boolean {
  return grants.get(installationId)?.has(fullName) ?? false;
}

/**
 * Behaves like GitHub, as the real client in src/github/app.ts reports it
 * (github-client.test.ts pins each of these against GitHub's responses), and
 * as preflight.test.ts models it.
 */
const github: GithubClient = {
  getRepo: (_reader, owner, repo) => {
    const meta = world.get(`${owner}/${repo}`);
    return Promise.resolve(meta?.visibility === "public" ? meta : null);
  },
  getRepoAsInstallation: (installationId, owner, repo) => {
    if (!grants.has(installationId)) return Promise.resolve(null);
    const fullName = `${owner}/${repo}`;
    const meta = world.get(fullName);
    if (meta === undefined) return Promise.resolve(null);
    const visible = meta.visibility === "public" || granted(installationId, fullName);
    return Promise.resolve(visible ? meta : null);
  },
  getUserByLogin: () => Promise.resolve(null),
  getInstallationAccount: (installationId) => {
    const login = logins.get(installationId);
    return Promise.resolve(login === undefined ? null : { login });
  },
  mintInstallationToken: (installationId) => {
    if (!grants.has(installationId)) {
      return Promise.reject(Object.assign(new Error("HttpError: Not Found"), { status: 404 }));
    }
    minted.push(installationId);
    return Promise.resolve(tokenOf(installationId));
  },
};

/** A name nothing serves: git cannot read it, anonymously or not. */
const gitUrlFor = (fullName: string): string =>
  remotes.get(fullName) ?? pathToFileURL(join(scratch, "missing", fullName)).toString();

/** The real repo cache, recording each ensureCheckout so a test sees the prewarm and can wait for it. */
function recording(inner: RepoCache): RepoCache {
  return {
    ...inner,
    ensureCheckout: (request) => {
      const done = inner.ensureCheckout(request);
      prewarms.push({ request, done });
      return done;
    },
  };
}

function deps(): ChatStartDeps {
  return { db, github, gitUrlFor, repoCache: recording(cache) };
}

function start(orgId: string, repoId: string): Promise<ChatStartResult> {
  return startChatSession(deps(), { orgId, userId: USER, repoId });
}

function sessionOf(result: ChatStartResult): StoredSession {
  if (result.kind !== "started") throw new Error(`expected a started session, got ${result.kind}`);
  return result.session;
}

function metaOf(githubId: string, fullName: string, visibility: "public" | "private") {
  return {
    githubId,
    fullName,
    visibility,
    defaultBranch: "main",
    sizeKb: 1,
    cloneUrl: `https://github.com/${fullName}.git`,
    description: null,
    language: null,
    stars: 0,
  };
}

/** A fixture repository, removed after the last test. */
function repoWithHistory(commits: Array<Record<string, string>>) {
  const fixture = createRepoWithHistory(commits);
  fixtureDirs.push(fixture.dir);
  return fixture;
}

/** A public repository: anyone can read its file:// fixture. */
function publishOnGithub(githubId: string, fullName: string) {
  const fixture = repoWithHistory([{ "README.md": "# one\n" }, { "README.md": "# two\n" }]);
  world.set(fullName, metaOf(githubId, fullName, "public"));
  remotes.set(fullName, fixture.url);
  return fixture;
}

/** The repository turns private: git answers 401 to anything but a granted token. */
function makePrivate(githubId: string, fullName: string, dir: string): void {
  world.set(fullName, metaOf(githubId, fullName, "private"));
  remotes.set(fullName, gitServer.serve(fullName, dir));
}

/** A private repository from the start. */
function privateOnGithub(githubId: string, fullName: string) {
  const fixture = repoWithHistory([{ "README.md": "# secret\n" }]);
  makePrivate(githubId, fullName, fixture.dir);
  return fixture;
}

/** Adds the repository to an Organization's Workspace, as add-repo does. */
async function addToWorkspace(
  orgId: string,
  repo: { githubId: string; fullName: string; visibility: "public" | "private" },
): Promise<string> {
  const [row] = await db
    .insert(repos)
    .values({ ...repo, defaultBranch: "main" })
    .returning({ id: repos.id });
  const repoId = row!.id;
  await withOrgContext(db, orgId, (tx) =>
    tx.insert(workspaceRepos).values({ orgId, repoId, addedBy: USER }),
  );
  return repoId;
}

async function visibilityOf(repoId: string): Promise<string | undefined> {
  const [row] = await db
    .select({ visibility: repos.visibility })
    .from(repos)
    .where(eq(repos.id, repoId));
  return row?.visibility;
}

async function workspaceStatus(orgId: string, repoId: string): Promise<string | undefined> {
  const [row] = await withOrgContext(db, orgId, (tx) =>
    tx
      .select({ status: workspaceRepos.status })
      .from(workspaceRepos)
      .where(and(eq(workspaceRepos.orgId, orgId), eq(workspaceRepos.repoId, repoId))),
  );
  return row?.status;
}

async function revisionStatus(orgId: string, revisionId: string): Promise<string | undefined> {
  const [row] = await withOrgContext(db, orgId, (tx) =>
    tx
      .select({ status: wikiRevisions.status })
      .from(wikiRevisions)
      .where(eq(wikiRevisions.id, revisionId)),
  );
  return row?.status;
}

function sessionsOf(orgId: string, repoId: string) {
  return withOrgContext(db, orgId, (tx) =>
    tx
      .select({ id: chatSessions.id, revisionId: chatSessions.revisionId })
      .from(chatSessions)
      .where(eq(chatSessions.repoId, repoId)),
  );
}

beforeAll(async () => {
  ({ db, close: closeDb } = setupTestDb());
  await resetTestDb();
  await seedOrganizations([ORG_A, ORG_B]);
  await seedUser(USER, [ORG_A]);
  scratch = mkdtempSync(join(tmpdir(), "clavis-chat-start-"));
  cache = createRepoCache({ rootDir: join(scratch, "cache") });
  gitServer = await startGitHttpServer((fullName, password) =>
    [...grants].some(([id, names]) => password === tokenOf(id) && names.has(fullName)),
  );
  outage = createServer((_req, res) => {
    res.writeHead(503);
    res.end();
  });
  await new Promise<void>((resolve) => outage.listen(0, "127.0.0.1", resolve));
  outageUrl = `http://127.0.0.1:${(outage.address() as AddressInfo).port}`;
  await recordInstallation(db, { orgId: ORG_A, installationId: "inst-a", accountLogin: "acme" });
  await recordInstallation(db, { orgId: ORG_B, installationId: "inst-b", accountLogin: "beta" });
  await saveOrgLlmConfig(db, SEALING_KEY, {
    orgId: ORG_A,
    model: "anthropic/claude-haiku-5.5",
    apiKey: "sk-or-v1-org-a",
  });
});

afterAll(async () => {
  await gitServer?.close();
  if (outage) {
    outage.closeAllConnections();
    await new Promise<void>((resolve) => outage.close(() => resolve()));
  }
  await closeDb?.();
  for (const dir of [scratch, ...fixtureDirs]) {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

beforeEach(() => {
  // git talks to the local servers, and a proxy configured on the machine must
  // not route it away (as in git.test.ts). libcurl reads the lowercase name
  // before NO_PROXY; Windows treats the two as one variable, so stubbing both
  // there would leave it set after unstubAllEnvs.
  vi.stubEnv("no_proxy", "127.0.0.1");
  minted.length = 0;
});

afterEach(async () => {
  // A prewarm outlives the start that began it: let it land before the next test.
  await Promise.allSettled(prewarms.map((prewarm) => prewarm.done));
  prewarms.length = 0;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("startChatSession", () => {
  it("refuses a repository outside the Organization's Workspace, and writes nothing", async () => {
    publishOnGithub("5001", "acme/elsewhere");
    const repoId = await addToWorkspace(ORG_A, {
      githubId: "5001",
      fullName: "acme/elsewhere",
      visibility: "public",
    });

    for (const target of [
      { orgId: ORG_B, repoId },
      { orgId: ORG_A, repoId: randomUUID() },
      { orgId: ORG_A, repoId: "not-a-uuid" },
    ]) {
      expect(await start(target.orgId, target.repoId)).toEqual({ kind: "not_in_workspace" });
    }
    expect(await sessionsOf(ORG_B, repoId)).toEqual([]);
    expect(prewarms).toEqual([]);
  });

  it("pins a public repository's published wiki and starts cloning its commit", async () => {
    const fixture = publishOnGithub("5002", "acme/lib");
    const repoId = await addToWorkspace(ORG_A, {
      githubId: "5002",
      fullName: "acme/lib",
      visibility: "public",
    });
    const revisionId = await publishWiki(db, { repoId, orgId: null, commitSha: fixture.shas[1]! });

    const result = await start(ORG_A, repoId);

    expect(result).toEqual({
      kind: "started",
      session: {
        id: expect.any(String) as unknown,
        orgId: ORG_A,
        userId: USER,
        repoId,
        revisionId,
        title: null,
        createdAt: expect.any(Date) as unknown,
        lastMessageAt: expect.any(Date) as unknown,
        sharedAt: null,
      },
    });
    expect(await sessionsOf(ORG_A, repoId)).toEqual([{ id: sessionOf(result).id, revisionId }]);
    // Started before the start returned, and not awaited by it.
    expect(prewarms).toHaveLength(1);
    const [prewarm] = prewarms;
    expect(prewarm!.request).toMatchObject({
      repoId,
      commitSha: fixture.shas[1],
      cloneUrl: fixture.url,
    });
    expect(await prewarm!.request.getToken()).toBeNull();
    expect(existsSync(await prewarm!.done)).toBe(true);
    expect(minted).toEqual([]);
  });

  it("answers no_wiki when the repository serves no wiki, and starts no checkout", async () => {
    publishOnGithub("5003", "acme/unpublished");
    const repoId = await addToWorkspace(ORG_A, {
      githubId: "5003",
      fullName: "acme/unpublished",
      visibility: "public",
    });

    expect(await start(ORG_A, repoId)).toEqual({ kind: "no_wiki" });
    expect(await sessionsOf(ORG_A, repoId)).toEqual([]);
    expect(prewarms).toEqual([]);
  });

  it("answers no_wiki for a repository nobody has pushed to, before reconciling anything", async () => {
    const empty = repoWithHistory([]);
    world.set("acme/empty", metaOf("5004", "acme/empty", "public"));
    remotes.set("acme/empty", empty.url);
    // Stored private while anyone can read it: a reconciliation would write public.
    const repoId = await addToWorkspace(ORG_A, {
      githubId: "5004",
      fullName: "acme/empty",
      visibility: "private",
    });

    expect(await start(ORG_A, repoId)).toEqual({ kind: "no_wiki" });
    expect(await visibilityOf(repoId)).toBe("private");
    expect(await sessionsOf(ORG_A, repoId)).toEqual([]);
  });

  it("quarantines the public wiki and purges the checkouts of a repository that turned private; no private wiki is no_wiki", async () => {
    const fixture = publishOnGithub("5005", "acme/flip");
    const repoId = await addToWorkspace(ORG_A, {
      githubId: "5005",
      fullName: "acme/flip",
      visibility: "public",
    });
    const publicRevision = await publishWiki(db, {
      repoId,
      orgId: null,
      commitSha: fixture.shas[1]!,
    });
    const checkout = await cache.ensureCheckout({
      repoId,
      commitSha: fixture.shas[1]!,
      cloneUrl: fixture.url,
      getToken: () => Promise.resolve(null),
    });
    // Private now: anonymous git is refused, and the org's installation was granted it.
    makePrivate("5005", "acme/flip", fixture.dir);
    grants.get("inst-a")!.add("acme/flip");

    expect(await start(ORG_A, repoId)).toEqual({ kind: "no_wiki" });

    expect(await visibilityOf(repoId)).toBe("private");
    expect(await revisionStatus(ORG_A, publicRevision)).toBe("quarantined");
    expect(existsSync(checkout)).toBe(false);
    expect(await workspaceStatus(ORG_A, repoId)).toBe("active");
    // One token, to read the head through the installation.
    expect(minted).toEqual(["inst-a"]);
    expect(await sessionsOf(ORG_A, repoId)).toEqual([]);
    expect(prewarms).toEqual([]);
  });

  it("asks for a Refresh, and writes nothing, when a repository stored private reads publicly again", async () => {
    // Quarantined when the repository turned private; it reads publicly again now, which could
    // be another repository under its old name: only a Refresh compares the GitHub ids.
    const fixture = publishOnGithub("5020", "acme/back");
    const repoId = await addToWorkspace(ORG_A, {
      githubId: "5020",
      fullName: "acme/back",
      visibility: "private",
    });
    const publicRevision = await publishWiki(db, {
      repoId,
      orgId: null,
      commitSha: fixture.shas[1]!,
    });
    await quarantinePublicRevisions(db, repoId);

    expect(await start(ORG_A, repoId)).toEqual({ kind: "refresh_required" });

    expect(await visibilityOf(repoId)).toBe("private");
    expect(await revisionStatus(ORG_A, publicRevision)).toBe("quarantined");
    expect(await workspaceStatus(ORG_A, repoId)).toBe("active");
    expect(await sessionsOf(ORG_A, repoId)).toEqual([]);
    expect(prewarms).toEqual([]);
    expect(minted).toEqual([]);
  });

  it("pins the Organization's private wiki once the repository turned private, and clones it with an installation token", async () => {
    const fixture = publishOnGithub("5006", "acme/flip-kept");
    const repoId = await addToWorkspace(ORG_A, {
      githubId: "5006",
      fullName: "acme/flip-kept",
      visibility: "public",
    });
    const publicRevision = await publishWiki(db, {
      repoId,
      orgId: null,
      commitSha: fixture.shas[1]!,
    });
    // The Organization's own wiki, generated while the repository was private once before.
    const privateRevision = await publishWiki(db, {
      repoId,
      orgId: ORG_A,
      commitSha: fixture.shas[0]!,
    });
    makePrivate("5006", "acme/flip-kept", fixture.dir);
    grants.get("inst-a")!.add("acme/flip-kept");

    const session = sessionOf(await start(ORG_A, repoId));

    expect(session.revisionId).toBe(privateRevision);
    expect(await visibilityOf(repoId)).toBe("private");
    expect(await revisionStatus(ORG_A, publicRevision)).toBe("quarantined");
    expect(prewarms).toHaveLength(1);
    const [prewarm] = prewarms;
    expect(prewarm!.request).toMatchObject({
      repoId,
      commitSha: fixture.shas[0],
      cloneUrl: gitUrlFor("acme/flip-kept"),
    });
    expect(existsSync(await prewarm!.done)).toBe(true);
    // One token to read the head, one for the clone the cache made on its miss.
    expect(minted).toEqual(["inst-a", "inst-a"]);
  });

  it("starts on a private wiki when the Organization has no LLM Configuration: Clavis's key answers it", async () => {
    const fixture = publishOnGithub("5007", "beta/flip");
    const repoId = await addToWorkspace(ORG_B, {
      githubId: "5007",
      fullName: "beta/flip",
      visibility: "public",
    });
    const publicRevision = await publishWiki(db, {
      repoId,
      orgId: null,
      commitSha: fixture.shas[1]!,
    });
    const privateRevision = await publishWiki(db, {
      repoId,
      orgId: ORG_B,
      commitSha: fixture.shas[0]!,
    });
    makePrivate("5007", "beta/flip", fixture.dir);
    grants.get("inst-b")!.add("beta/flip");

    const session = sessionOf(await start(ORG_B, repoId));

    expect(session.revisionId).toBe(privateRevision);
    expect(await visibilityOf(repoId)).toBe("private");
    expect(await revisionStatus(ORG_B, publicRevision)).toBe("quarantined");
    expect(await sessionsOf(ORG_B, repoId)).toEqual([
      { id: session.id, revisionId: privateRevision },
    ]);
    expect(prewarms).toHaveLength(1);
  });

  it("still pins the private wiki when no installation can read the repository any more: entry broken, checkouts purged, nothing cloned", async () => {
    const fixture = privateOnGithub("5008", "acme/revoked");
    grants.get("inst-a")!.add("acme/revoked");
    const repoId = await addToWorkspace(ORG_A, {
      githubId: "5008",
      fullName: "acme/revoked",
      visibility: "private",
    });
    const privateRevision = await publishWiki(db, {
      repoId,
      orgId: ORG_A,
      commitSha: fixture.shas[0]!,
    });
    const checkout = await cache.ensureCheckout({
      repoId,
      commitSha: fixture.shas[0]!,
      cloneUrl: gitUrlFor("acme/revoked"),
      getToken: () => Promise.resolve(tokenOf("inst-a")),
    });
    // The owner revokes the installation's grant on github.com.
    grants.get("inst-a")!.delete("acme/revoked");

    const session = sessionOf(await start(ORG_A, repoId));

    expect(session.revisionId).toBe(privateRevision);
    expect(await workspaceStatus(ORG_A, repoId)).toBe("broken");
    // Source the entry can no longer prove it may read does not stay on disk, nor come back.
    expect(existsSync(checkout)).toBe(false);
    expect(prewarms).toEqual([]);
    expect(minted).toEqual([]);
  });

  it("throws when git cannot reach the repository, and writes nothing", async () => {
    const repoId = await addToWorkspace(ORG_A, {
      githubId: "5009",
      fullName: "acme/down",
      visibility: "public",
    });
    remotes.set("acme/down", `${outageUrl}/acme/down.git`);

    await expect(start(ORG_A, repoId)).rejects.toThrow(GitCommandError);

    expect(await visibilityOf(repoId)).toBe("public");
    expect(await workspaceStatus(ORG_A, repoId)).toBe("active");
    expect(await sessionsOf(ORG_A, repoId)).toEqual([]);
  });

  it("logs a checkout that fails in the background once, without its token, and still starts", async () => {
    privateOnGithub("5010", "acme/rewritten");
    grants.get("inst-a")!.add("acme/rewritten");
    const repoId = await addToWorkspace(ORG_A, {
      githubId: "5010",
      fullName: "acme/rewritten",
      visibility: "private",
    });
    // The wiki's commit is gone from the repository, so its clone fails.
    const revisionId = await publishWiki(db, { repoId, orgId: ORG_A, commitSha: GONE_SHA });
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const session = sessionOf(await start(ORG_A, repoId));

    expect(session.revisionId).toBe(revisionId);
    // Nothing else handles the prewarm's rejection: were it not caught, Vitest
    // would fail the run on the unhandled rejection.
    await vi.waitFor(() => expect(logged).toHaveBeenCalledTimes(1), { timeout: 20_000 });
    const line = JSON.stringify(logged.mock.calls);
    expect(line).toContain(repoId);
    expect(line).toContain(GONE_SHA);
    // A token was minted for the clone, and it is nowhere in the log.
    expect(minted).toEqual(["inst-a", "inst-a"]);
    expect(line).not.toContain(tokenOf("inst-a"));
  });
});
