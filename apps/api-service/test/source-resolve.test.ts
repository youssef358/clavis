import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../src/db/client.js";
import type { GithubClient, GithubRepoMetadata } from "../src/github/client.js";
import { recordInstallation } from "../src/github/installations.js";
import {
  githubGitUrl,
  mintTokenFor,
  SourceUnavailableError,
  type RepoRow,
  type SourceDeps,
} from "../src/source/resolve.js";
import { resetTestDb, seedOrganizations, setupTestDb } from "./helpers/test-db.js";

/** Installations inst-a (GitHub account acme) and inst-a2 (acme-labs). */
const ORG_A = "org_source_a";
/** Installation inst-b (GitHub account beta). */
const ORG_B = "org_source_b";
/** Installation inst-gone, which GitHub no longer knows: the App was uninstalled. */
const ORG_C = "org_source_c";
/** No installation at all. */
const ORG_D = "org_source_d";

let db: Db;
let closeDb: () => Promise<void>;

/** Every repository on this fake GitHub, by full name. */
const world = new Map<string, GithubRepoMetadata>();
/** The repositories each installation was granted. */
const grants = new Map<string, Set<string>>([
  ["inst-a", new Set()],
  ["inst-a2", new Set()],
  ["inst-b", new Set()],
]);
/** The GitHub account each installation belongs to. */
const logins = new Map([
  ["inst-a", "acme"],
  ["inst-a2", "acme-labs"],
  ["inst-b", "beta"],
]);
/** Installation ids a token was minted for, in order. */
const minted: string[] = [];

const tokenOf = (installationId: string) => `ghs_${installationId}`;

/**
 * Behaves like GitHub, as the real client in src/github/app.ts reports it
 * (github-client.test.ts pins each of these against GitHub's responses). An
 * installation token reads any public repository and the private ones it was
 * granted; a repository it may not see, and any repository through an
 * installation GitHub no longer knows, is null. Minting a token for an unknown
 * installation is GitHub's 404, which the real client throws.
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
    const visible = meta.visibility === "public" || grants.get(installationId)!.has(fullName);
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

/** mintTokenFor never runs git: a URL nothing serves. */
const source = (): SourceDeps => ({
  db,
  github,
  gitUrlFor: (fullName) => `file:///nowhere/${fullName}`,
});

/** A private repository on the fake GitHub, granted to `granted`. */
function privateRepo(githubId: string, fullName: string, granted: string[] = []): RepoRow {
  world.set(fullName, {
    githubId,
    fullName,
    visibility: "private",
    defaultBranch: "main",
    sizeKb: 1,
    cloneUrl: githubGitUrl(fullName),
    description: null,
    language: null,
    stars: 0,
  });
  for (const installationId of granted) grants.get(installationId)!.add(fullName);
  return { id: randomUUID(), githubId, fullName, visibility: "private", defaultBranch: "main" };
}

/** What `attempt` rejected with, which must be a SourceUnavailableError. */
async function unavailable(attempt: Promise<unknown>): Promise<SourceUnavailableError> {
  const error = await attempt.then(
    () => null,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(SourceUnavailableError);
  return error as SourceUnavailableError;
}

beforeAll(async () => {
  ({ db, close: closeDb } = setupTestDb());
  await resetTestDb();
  await seedOrganizations([ORG_A, ORG_B, ORG_C, ORG_D]);
  await recordInstallation(db, { orgId: ORG_A, installationId: "inst-a", accountLogin: "acme" });
  await recordInstallation(db, {
    orgId: ORG_A,
    installationId: "inst-a2",
    accountLogin: "acme-labs",
  });
  await recordInstallation(db, { orgId: ORG_B, installationId: "inst-b", accountLogin: "beta" });
  await recordInstallation(db, {
    orgId: ORG_C,
    installationId: "inst-gone",
    accountLogin: "gamma",
  });
});

afterAll(async () => {
  await closeDb?.();
});

beforeEach(() => {
  minted.length = 0;
});

describe("githubGitUrl", () => {
  it("is the repository's HTTPS git URL on github.com", () => {
    expect(githubGitUrl("acme/lib")).toBe("https://github.com/acme/lib.git");
  });
});

describe("mintTokenFor", () => {
  it("re-resolves the covering installation on every call, preferred first", async () => {
    const repo = privateRepo("4001", "acme/moving", ["inst-a"]);

    expect(await mintTokenFor(source(), { orgId: ORG_A, repo, preferred: "inst-a" })).toBe(
      tokenOf("inst-a"),
    );

    // Transferred to the other GitHub account this org installed the App on.
    grants.get("inst-a")!.delete("acme/moving");
    grants.get("inst-a2")!.add("acme/moving");
    expect(await mintTokenFor(source(), { orgId: ORG_A, repo, preferred: "inst-a" })).toBe(
      tokenOf("inst-a2"),
    );
    expect(minted).toEqual(["inst-a", "inst-a2"]);
  });

  it("throws SourceUnavailableError when the grant was revoked everywhere, naming each installation asked", async () => {
    // Revoked everywhere: the Organization's to fix, not a transient error.
    const repo = privateRepo("4002", "acme/revoked");

    const revoked = await unavailable(
      mintTokenFor(source(), { orgId: ORG_A, repo, preferred: "inst-a" }),
    );

    expect(revoked.message).toBe(
      `no installation of organization ${ORG_A} can read GitHub repository 4002 as ` +
        "acme/revoked: installation inst-a cannot see it; installation inst-a2 cannot see it",
    );
    expect(minted).toEqual([]);
  });

  it("passes over an installation that sees another repository under the same name", async () => {
    // The Workspace entry is GitHub repository 4003; it was renamed away, and
    // repository 4999 now holds its old name.
    privateRepo("4999", "acme/renamed", ["inst-a"]);
    const repo: RepoRow = {
      id: randomUUID(),
      githubId: "4003",
      fullName: "acme/renamed",
      visibility: "private",
      defaultBranch: "main",
    };

    const failure = await unavailable(
      mintTokenFor(source(), { orgId: ORG_A, repo, preferred: null }),
    );

    expect(failure.message).toContain(
      "installation inst-a sees another repository (GitHub id 4999)",
    );
    expect(minted).toEqual([]);
  });

  it("reads an App that was uninstalled, and an Organization with no installation, as lost access", async () => {
    const repo = privateRepo("4004", "gamma/internal");

    const uninstalled = await unavailable(
      mintTokenFor(source(), { orgId: ORG_C, repo, preferred: "inst-gone" }),
    );
    const none = await unavailable(mintTokenFor(source(), { orgId: ORG_D, repo, preferred: null }));

    expect(uninstalled.message).toMatch(/: installation inst-gone cannot see it$/);
    expect(none.message).toMatch(/: it has no installation$/);
    expect(minted).toEqual([]);
  });

  it("never uses another org's installation, even when it is the preferred one", async () => {
    const repo = privateRepo("4005", "acme/elsewhere", ["inst-b"]);

    const failure = await unavailable(
      mintTokenFor(source(), { orgId: ORG_A, repo, preferred: "inst-b" }),
    );

    expect(failure.message).not.toContain("inst-b");
    expect(minted).toEqual([]);
  });
});
