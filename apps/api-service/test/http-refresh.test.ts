import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getGithubAccessToken } from "../src/auth/github-token.js";
import { createApp } from "../src/http/app.js";
import {
  GithubInstallationUnavailableError,
  GithubUserTokenRejectedError,
  type GithubClient,
  type GithubRepoMetadata,
} from "../src/github/client.js";
import type { Db } from "../src/db/client.js";
import { repos } from "../src/db/schema.js";
import type { MemberGenerationInput } from "../src/generation/job.js";
import { recordInstallation } from "../src/github/installations.js";
import type { GenerationStarter } from "../src/temporal/client.js";
import { generationWorkflowId } from "../src/temporal/ids.js";
import { OAUTH_APP, createGithubOAuthStandIn } from "./helpers/github-oauth.js";
import {
  resetTestDb,
  seedGithubAccount,
  seedOrganizations,
  seedUser,
  setupTestDb,
} from "./helpers/test-db.js";

const ORG = "org_refresh";
const OTHER_ORG = "org_refresh_other";
const USER = "user_refresh";
const OTHER_USER = "user_refresh_other";
/** ORG's GitHub App installation. OTHER_ORG has none. */
const INSTALLATION = "inst-refresh";
/** Clavis's own installation, which reads public data for every Organization when configured. */
const PLATFORM_INSTALLATION = "inst-platform";

/** The installation the API reads public GitHub data through first, or null (unset). */
let platformInstallationId: string | null = null;
/** Every token a read as the member was made with, in order. */
const userReads: Array<string | null> = [];

let db: Db;
let close: () => Promise<void>;

function meta(githubId: string, fullName: string, sizeKb = 500): GithubRepoMetadata {
  return {
    githubId,
    fullName,
    visibility: "public",
    defaultBranch: "main",
    sizeKb,
    cloneUrl: `https://github.com/${fullName}.git`,
    description: null,
    language: null,
    stars: 0,
  };
}

/** GitHub answers an installation with a private repository's own words, as for a public one. */
function privateMeta(githubId: string, fullName: string): GithubRepoMetadata {
  return {
    ...meta(githubId, fullName),
    visibility: "private",
    description: "Billing jobs for the internal ledger.",
    language: "Go",
    stars: 3,
  };
}

/** The repositories on this fake GitHub, by github id. Tests change it. */
const world = new Map<string, GithubRepoMetadata>();
/** Old name → github id, the way GitHub keeps redirecting a renamed repository. */
const renamedFrom = new Map<string, string>();
/**
 * GitHub ids of the private repositories INSTALLATION was granted. GitHub
 * grants a repository, not a name, so a grant follows a rename.
 */
const granted = new Set<string>();

/**
 * Resolves a name as GitHub's API does: the repository that has the name now,
 * else the repository that was renamed away from it (GitHub answers the old
 * name with a redirect, which fetch follows). Reusing the name for a new
 * repository ends the redirect — the new one wins.
 */
function resolve(fullName: string): GithubRepoMetadata | null {
  for (const repo of world.values()) {
    if (repo.fullName === fullName) return repo;
  }
  const movedId = renamedFrom.get(fullName);
  return movedId ? (world.get(movedId) ?? null) : null;
}

/** GitHub's token endpoint, which issues and refreshes the login App's user tokens. */
const githubOAuth = createGithubOAuthStandIn();

/**
 * Answers as GitHub does. The login token has no repo scope, so it sees public
 * repositories only and gets a 404 for a private one; a login token GitHub no
 * longer accepts is a 401, which the real client reports as
 * GithubUserTokenRejectedError. An installation token reads every public
 * repository and the private ones it was granted; GitHub mints tokens only for
 * the installations it knows.
 */
const fakeGithub: GithubClient = {
  getRepo: (reader, owner, repo) => {
    if ("installationId" in reader) {
      const known = [INSTALLATION, PLATFORM_INSTALLATION].includes(reader.installationId);
      if (!known) {
        return Promise.reject(
          new GithubInstallationUnavailableError(
            `GitHub minted no token for installation ${reader.installationId} (404).`,
          ),
        );
      }
      const found = resolve(`${owner}/${repo}`);
      const sees =
        found !== null &&
        (found.visibility === "public" ||
          (reader.installationId === INSTALLATION && granted.has(found.githubId)));
      return Promise.resolve(sees ? found : null);
    }
    const token = reader.userToken;
    userReads.push(token);
    if (token !== null && !githubOAuth.accepts(token)) {
      return Promise.reject(
        new GithubUserTokenRejectedError("GitHub refused the signed-in user's token (401)."),
      );
    }
    const found = resolve(`${owner}/${repo}`);
    return Promise.resolve(found?.visibility === "public" ? found : null);
  },
  getRepoAsInstallation: (installationId, owner, repo) => {
    const found = resolve(`${owner}/${repo}`);
    const sees =
      installationId === INSTALLATION &&
      found !== null &&
      (found.visibility === "public" || granted.has(found.githubId));
    return Promise.resolve(sees ? found : null);
  },
  getUserByLogin: () => Promise.resolve(null),
  getInstallationAccount: () => Promise.resolve(null),
  // Only the worker mints installation tokens; no API route calls this.
  mintInstallationToken: () => Promise.reject(new Error("the API never mints a token")),
};

const starts: MemberGenerationInput[] = [];
/** Answers as createGenerationStarter does; no run ever finishes in this file. */
const running = new Set<string>();
const fakeStarter: GenerationStarter = {
  start: (input) => {
    starts.push(input);
    const workflowId = generationWorkflowId(input.orgId, input.repoId);
    const started = !running.has(workflowId);
    running.add(workflowId);
    return Promise.resolve({ workflowId, started });
  },
};

function appFor(userId: string, generation: GenerationStarter | null = fakeStarter) {
  return createApp({
    auth: null,
    db,
    github: {
      client: fakeGithub,
      slug: "clavis-test",
      maxRepoSizeKb: 2_000_000,
      platformInstallationId,
      userToken: (id, options) =>
        getGithubAccessToken({ db, oauthApp: OAUTH_APP, fetch: githubOAuth.fetch }, id, options),
    },
    generation,
    getSession: () => Promise.resolve({ user: { id: userId } }),
  });
}

/** Adds through the API (starting nothing) and returns the new repo id. */
async function added(fullName: string, orgId = ORG, userId = USER): Promise<string> {
  const res = await appFor(userId, null).request(`/api/orgs/${orgId}/repos`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ref: fullName }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { repoId: string }).repoId;
}

async function refresh(
  repoId: string,
  opts: { orgId?: string; generation?: GenerationStarter | null; userId?: string } = {},
) {
  const orgId = opts.orgId ?? ORG;
  // Bodyless, but typed JSON as the web-app's client sends every write: a POST
  // with no content-type counts as a form post, which the CSRF check refuses
  // without the public Origin.
  const res = await appFor(opts.userId ?? USER, opts.generation).request(
    `/api/orgs/${orgId}/repos/${repoId}/refresh`,
    { method: "POST", headers: { "content-type": "application/json" } },
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function fullNames(orgId: string): Promise<string[]> {
  const res = await appFor(USER).request(`/api/orgs/${orgId}/repos`);
  const body = (await res.json()) as { repos: { fullName: string }[] };
  return body.repos.map((r) => r.fullName).sort();
}

beforeAll(async () => {
  ({ db, close } = setupTestDb());
  await resetTestDb();
  await seedOrganizations([ORG, OTHER_ORG]);
  await seedUser(USER, [ORG]);
  await seedUser(OTHER_USER, [OTHER_ORG]);
  await recordInstallation(db, { orgId: ORG, installationId: INSTALLATION, accountLogin: "acme" });
});

afterAll(async () => {
  await close();
});

beforeEach(() => {
  starts.length = 0;
});

describe("POST /api/orgs/:orgId/repos/:repoId/refresh", () => {
  it("403s for an org the user does not belong to", async () => {
    world.set("5000", meta("5000", "acme/theirs-403"));
    const repoId = await added("acme/theirs-403", OTHER_ORG, OTHER_USER);
    expect((await refresh(repoId, { orgId: OTHER_ORG })).status).toBe(403);
  });

  it("starts a refresh generation and answers 202 with its id", async () => {
    world.set("5001", meta("5001", "acme/lib"));
    const repoId = await added("acme/lib");

    const { status, body } = await refresh(repoId);
    expect(status).toBe(202);
    expect(body).toEqual({ workflowId: generationWorkflowId(ORG, repoId), started: true });
    expect(starts).toEqual([{ orgId: ORG, repoId, trigger: "refresh", userId: USER }]);
  });

  it("joins the running generation on a second refresh", async () => {
    world.set("5002", meta("5002", "acme/twice"));
    const repoId = await added("acme/twice");
    await refresh(repoId);

    const { status, body } = await refresh(repoId);
    expect(status).toBe(202);
    expect(body).toEqual({ workflowId: generationWorkflowId(ORG, repoId), started: false });
  });

  it("404s for a repo in another org's workspace", async () => {
    world.set("5003", meta("5003", "acme/theirs"));
    const repoId = await added("acme/theirs", OTHER_ORG, OTHER_USER);

    const { status, body } = await refresh(repoId);
    expect(status).toBe(404);
    expect(body.error).toBe("not_in_workspace");
    expect(starts).toEqual([]);
  });

  it("404s for a repo id that is not a uuid", async () => {
    const { status, body } = await refresh("not-a-uuid");
    expect(status).toBe(404);
    expect(body.error).toBe("not_in_workspace");
  });

  it("409s when the name now belongs to a different repository", async () => {
    world.set("5004", meta("5004", "acme/reused"));
    const repoId = await added("acme/reused");
    // Renamed away, and someone created a new repository under the old name.
    world.set("5004", meta("5004", "acme/moved-on"));
    renamedFrom.set("acme/reused", "5004");
    world.set("5005", meta("5005", "acme/reused"));

    const { status, body } = await refresh(repoId);
    expect(status).toBe(409);
    expect(body).toEqual({
      error: "replaced",
      message:
        "The repository at this name is no longer the one in your workspace. If it was " +
        "renamed, add it again under its new name.",
    });
    expect(starts).toEqual([]);
  });

  it("413s when the repo grew past the size limit", async () => {
    world.set("5006", meta("5006", "acme/growing"));
    const repoId = await added("acme/growing");
    world.set("5006", meta("5006", "acme/growing", 9_000_000));

    const { status, body } = await refresh(repoId);
    expect(status).toBe(413);
    expect(body.error).toBe("too_large");
    expect(starts).toEqual([]);
  });

  it("follows a rename and records the new name", async () => {
    world.set("5007", meta("5007", "acme/before-rename"));
    const repoId = await added("acme/before-rename");
    world.set("5007", meta("5007", "acme/after-rename"));
    renamedFrom.set("acme/before-rename", "5007");

    expect((await refresh(repoId)).status).toBe(202);
    expect(await fullNames(ORG)).toContain("acme/after-rename");
    expect(await fullNames(ORG)).not.toContain("acme/before-rename");
  });

  it("records GitHub's description, language and stars, and its nulls", async () => {
    world.set("5030", {
      ...meta("5030", "acme/described"),
      description: "Old words.",
      language: "JavaScript",
      stars: 10,
    });
    const repoId = await added("acme/described");
    world.set("5030", {
      ...meta("5030", "acme/described"),
      description: null,
      language: "TypeScript",
      stars: 12,
    });

    expect((await refresh(repoId)).status).toBe(202);
    const [row] = await db
      .select({ description: repos.description, language: repos.language, stars: repos.stars })
      .from(repos)
      .where(eq(repos.id, repoId));
    expect(row).toEqual({ description: null, language: "TypeScript", stars: 12 });
  });

  it("clears them when GitHub says the repository is now private, and leaves visibility to preflight", async () => {
    world.set("5031", {
      ...meta("5031", "acme/going-private"),
      description: "A public parser.",
      language: "Rust",
      stars: 40,
    });
    const repoId = await added("acme/going-private");
    // Renamed, given a new default branch, and made private; the installation was granted it.
    world.set("5031", { ...privateMeta("5031", "acme/now-private"), defaultBranch: "trunk" });
    renamedFrom.set("acme/going-private", "5031");
    granted.add("5031");

    expect((await refresh(repoId)).status).toBe(202);
    const [row] = await db
      .select({
        fullName: repos.fullName,
        defaultBranch: repos.defaultBranch,
        visibility: repos.visibility,
        description: repos.description,
        language: repos.language,
        stars: repos.stars,
      })
      .from(repos)
      .where(eq(repos.id, repoId));
    expect(row).toEqual({
      fullName: "acme/now-private",
      defaultBranch: "trunk",
      visibility: "public",
      description: null,
      language: null,
      stars: null,
    });
  });

  it("refreshes a private repo through the org's own installation", async () => {
    world.set("5011", privateMeta("5011", "acme/private-before"));
    granted.add("5011");
    const repoId = await added("acme/private-before");
    world.set("5011", privateMeta("5011", "acme/private-after"));
    renamedFrom.set("acme/private-before", "5011");

    const { status, body } = await refresh(repoId);
    expect(status).toBe(202);
    expect(body).toEqual({ workflowId: generationWorkflowId(ORG, repoId), started: true });
    expect(starts).toEqual([{ orgId: ORG, repoId, trigger: "refresh", userId: USER }]);
    // A lookup that finds nothing also answers 202, but records nothing. The
    // new name shows that the installation found the private repository.
    expect(await fullNames(ORG)).toContain("acme/private-after");
    expect(await fullNames(ORG)).not.toContain("acme/private-before");
  });

  it("409s when the installation now sees a different repository at the name", async () => {
    world.set("5012", privateMeta("5012", "acme/private-reused"));
    granted.add("5012");
    const repoId = await added("acme/private-reused");
    // Renamed away, and a new private repository took the name. The
    // installation was granted that one too.
    world.set("5012", privateMeta("5012", "acme/private-moved-on"));
    renamedFrom.set("acme/private-reused", "5012");
    world.set("5013", privateMeta("5013", "acme/private-reused"));
    granted.add("5013");

    const { status, body } = await refresh(repoId);
    expect(status).toBe(409);
    expect(body.error).toBe("replaced");
    expect(starts).toEqual([]);
  });

  it("still starts when nobody can see the repo any more, so preflight records it", async () => {
    world.set("5008", meta("5008", "acme/vanishing"));
    const repoId = await added("acme/vanishing");
    world.delete("5008");

    const { status } = await refresh(repoId);
    expect(status).toBe(202);
    expect(starts).toEqual([{ orgId: ORG, repoId, trigger: "refresh", userId: USER }]);
  });

  it("503s without a generation starter", async () => {
    world.set("5009", meta("5009", "acme/no-temporal"));
    const repoId = await added("acme/no-temporal");

    const { status, body } = await refresh(repoId, { generation: null });
    expect(status).toBe(503);
    expect(body.error).toBe("generation_unavailable");
  });

  it("503s when the generation cannot start", async () => {
    world.set("5010", meta("5010", "acme/temporal-down"));
    const repoId = await added("acme/temporal-down");
    const unreachable: GenerationStarter = {
      start: () => Promise.reject(new Error("Failed to start Workflow")),
    };
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { status, body } = await refresh(repoId, { generation: unreachable });
      expect(status).toBe(503);
      expect(body.error).toBe("generation_unavailable");
      expect(logged).toHaveBeenCalledOnce();
    } finally {
      logged.mockRestore();
    }
  });
});

describe("POST /api/orgs/:orgId/repos/:repoId/refresh — the GitHub sign-in", () => {
  /**
   * A member of OTHER_ORG, which has no installation, who signed in with GitHub: the member's
   * token reads public data there when no platform installation is set. USER has no GitHub
   * account row.
   */
  const SIGNED_IN = "user_refresh_signed_in";
  /** A member of ORG, whose own installation reads public data, who signed in with GitHub. */
  const SIGNED_IN_INSTALLED = "user_refresh_signed_in_installed";
  const HOUR = 3_600_000;
  const REAUTH = {
    error: "github_reauth",
    message: "Your GitHub sign-in has expired. Sign in with GitHub again.",
  };

  /** Runs `act` with every console method captured; returns what was printed. */
  async function capturingLogs(act: () => Promise<void>): Promise<string> {
    const methods = ["log", "info", "warn", "error", "debug"] as const;
    const spies = methods.map((method) => vi.spyOn(console, method).mockImplementation(() => {}));
    try {
      await act();
      return spies.flatMap((spy) => spy.mock.calls.flat().map((arg) => String(arg))).join("\n");
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  }

  /** A sign-in GitHub will not renew: its token expired, and a copy spent its refresh token. */
  async function deadSignIn(userId: string) {
    await seedGithubAccount(userId, {
      accessToken: "gho_expired_sign_in",
      accessTokenExpiresAt: new Date(Date.now() - HOUR),
      refreshToken: "ghr_already_spent",
    });
  }

  beforeAll(async () => {
    await seedUser(SIGNED_IN, [OTHER_ORG]);
    await seedUser(SIGNED_IN_INSTALLED, [ORG]);
  });

  beforeEach(() => {
    githubOAuth.requests.length = 0;
    userReads.length = 0;
    platformInstallationId = null;
  });

  afterAll(() => {
    platformInstallationId = null;
  });

  it("refreshes an expired sign-in, then starts the refresh generation", async () => {
    world.set("5020", meta("5020", "acme/signed-in"));
    const repoId = await added("acme/signed-in", OTHER_ORG, OTHER_USER);
    const tokens = githubOAuth.signIn();
    githubOAuth.expire(tokens.accessToken);
    await seedGithubAccount(SIGNED_IN, {
      ...tokens,
      accessTokenExpiresAt: new Date(Date.now() - HOUR),
    });

    const { status } = await refresh(repoId, { orgId: OTHER_ORG, userId: SIGNED_IN });

    expect(status).toBe(202);
    expect(githubOAuth.requests).toHaveLength(1);
    expect(starts).toEqual([{ orgId: OTHER_ORG, repoId, trigger: "refresh", userId: SIGNED_IN }]);
  });

  it("answers 401 github_reauth when GitHub will not refresh the sign-in", async () => {
    world.set("5021", meta("5021", "acme/stale-sign-in"));
    const repoId = await added("acme/stale-sign-in", OTHER_ORG, OTHER_USER);
    await deadSignIn(SIGNED_IN);
    let response: { status: number; body: Record<string, unknown> } | undefined;

    const logs = await capturingLogs(async () => {
      response = await refresh(repoId, { orgId: OTHER_ORG, userId: SIGNED_IN });
    });

    expect(response).toEqual({ status: 401, body: REAUTH });
    expect(starts).toEqual([]);
    for (const secret of ["gho_expired_sign_in", "ghr_already_spent", OAUTH_APP.clientSecret]) {
      expect(logs).not.toContain(secret);
    }
  });

  it("renews the sign-in once and reads again when GitHub refuses the token it is shown", async () => {
    world.set("5022", meta("5022", "acme/revoked-sign-in"));
    const repoId = await added("acme/revoked-sign-in", OTHER_ORG, OTHER_USER);
    userReads.length = 0;
    // Refused by GitHub although its stored expiry is hours away; its refresh token still works.
    const tokens = githubOAuth.signIn();
    githubOAuth.expire(tokens.accessToken);
    await seedGithubAccount(SIGNED_IN, {
      ...tokens,
      accessTokenExpiresAt: new Date(Date.now() + 2 * HOUR),
    });

    const { status } = await refresh(repoId, { orgId: OTHER_ORG, userId: SIGNED_IN });

    expect(status).toBe(202);
    expect(githubOAuth.requests).toHaveLength(1);
    expect(userReads).toHaveLength(2);
    expect(userReads[0]).toBe(tokens.accessToken);
    expect(githubOAuth.accepts(userReads[1] ?? null)).toBe(true);
  });

  it("answers 401 github_reauth when GitHub refuses the token it is shown and will not renew it", async () => {
    world.set("5023", meta("5023", "acme/copied-sign-in"));
    const repoId = await added("acme/copied-sign-in", OTHER_ORG, OTHER_USER);
    userReads.length = 0;
    await seedGithubAccount(SIGNED_IN, {
      accessToken: "gho_refused_sign_in",
      accessTokenExpiresAt: new Date(Date.now() + 2 * HOUR),
      refreshToken: "ghr_spent_by_a_copy",
    });
    let response: { status: number; body: Record<string, unknown> } | undefined;

    const logs = await capturingLogs(async () => {
      response = await refresh(repoId, { orgId: OTHER_ORG, userId: SIGNED_IN });
    });

    expect(response).toEqual({ status: 401, body: REAUTH });
    expect(userReads).toEqual(["gho_refused_sign_in"]);
    expect(githubOAuth.requests).toHaveLength(1);
    expect(starts).toEqual([]);
    for (const secret of ["gho_refused_sign_in", "ghr_spent_by_a_copy", OAUTH_APP.clientSecret]) {
      expect(logs).not.toContain(secret);
    }
  });

  it("starts the refresh with a dead sign-in when Clavis's own installation reads the repository", async () => {
    world.set("5024", meta("5024", "acme/platform-read"));
    const repoId = await added("acme/platform-read", OTHER_ORG, OTHER_USER);
    userReads.length = 0;
    await deadSignIn(SIGNED_IN);
    platformInstallationId = PLATFORM_INSTALLATION;

    const { status } = await refresh(repoId, { orgId: OTHER_ORG, userId: SIGNED_IN });

    expect(status).toBe(202);
    expect(userReads).toEqual([]);
    expect(githubOAuth.requests).toEqual([]);
  });

  it("starts the refresh with a dead sign-in when the Organization's own installation reads it", async () => {
    world.set("5025", meta("5025", "acme/org-read"));
    const repoId = await added("acme/org-read");
    await deadSignIn(SIGNED_IN_INSTALLED);

    const { status } = await refresh(repoId, { userId: SIGNED_IN_INSTALLED });

    expect(status).toBe(202);
    expect(userReads).toEqual([]);
    expect(githubOAuth.requests).toEqual([]);
  });
});
