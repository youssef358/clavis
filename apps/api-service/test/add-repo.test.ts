import { repoAdded } from "@clavis/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { getGithubAccessToken } from "../src/auth/github-token.js";
import { createApp } from "../src/http/app.js";
import {
  GithubInstallationUnavailableError,
  GithubUserTokenRejectedError,
  type GithubClient,
  type GithubRepoMetadata,
} from "../src/github/client.js";
import { withOrgContext, type Db } from "../src/db/client.js";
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

/** Has the GitHub App installed, granted acme/secret and acme/huge-secret. */
const ORG_A = "org_add_repo_a";
/** Has no installation at all. */
const ORG_NONE = "org_add_repo_none";
/** Has its own installation, which was granted none of ORG_A's repositories. */
const ORG_OTHER = "org_add_repo_other";
const USER = "user_add_repo";
const USER_NONE = "user_add_repo_none";
const USER_OTHER = "user_add_repo_other";

/** An account belongs to one Organization: each of the three has its own member. */
const MEMBER_OF: Record<string, string> = {
  [ORG_A]: USER,
  [ORG_NONE]: USER_NONE,
  [ORG_OTHER]: USER_OTHER,
};

function memberOf(orgId: string): string {
  const userId = MEMBER_OF[orgId];
  if (!userId) throw new Error(`no member seeded for ${orgId}`);
  return userId;
}

let db: Db;
let close: () => Promise<void>;

function meta(
  githubId: string,
  fullName: string,
  visibility: "public" | "private",
  sizeKb = 500,
  described: Pick<GithubRepoMetadata, "description" | "language" | "stars"> = {
    description: null,
    language: null,
    stars: 0,
  },
): GithubRepoMetadata {
  return {
    githubId,
    fullName,
    visibility,
    defaultBranch: "main",
    sizeKb,
    cloneUrl: `https://github.com/${fullName}.git`,
    ...described,
  };
}

/** Every repository that exists on this fake GitHub. */
const WORLD: GithubRepoMetadata[] = [
  meta("1001", "acme/public-lib", "public"),
  meta("1002", "acme/secret", "private"),
  meta("1003", "acme/huge", "public", 9_000_000),
  meta("1004", "acme/huge-secret", "private", 9_000_000),
  meta("1005", "acme/ungranted", "private"),
  meta("1006", "acme/described", "public", 500, {
    description: "Type guards for JavaScript values.",
    language: "TypeScript",
    stars: 1_700,
  }),
  // GitHub answers an installation with a private repository's own words, as for a public one.
  meta("1007", "acme/described-secret", "private", 500, {
    description: "Billing jobs for the internal ledger.",
    language: "Go",
    stars: 3,
  }),
  meta("1008", "acme/going-private", "public", 500, {
    description: "A public parser.",
    language: "Rust",
    stars: 40,
  }),
  meta("1009", "clavis/internal", "private"),
  meta("1010", "acme/via-platform", "public"),
  meta("1011", "acme/via-org-installation", "public"),
];

/**
 * The repositories each installation was granted when it was installed. GitHub mints tokens
 * for these installations only: any other id is one the App was removed from.
 */
const GRANTS: Record<string, string[]> = {
  "inst-a": ["acme/secret", "acme/huge-secret", "acme/described-secret"],
  "inst-other": [],
  // Clavis's own installation, which reads public data for every Organization. It was granted a
  // private repository of Clavis's own, which no Organization may reach through it.
  "inst-platform": ["clavis/internal"],
};

/** The installation that reads public GitHub data for every Organization, or null (unset). */
let platformInstallationId: string | null = null;

const find = (fullName: string) => WORLD.find((r) => r.fullName === fullName) ?? null;

/** GitHub's token endpoint, which issues and refreshes the login App's user tokens. */
const githubOAuth = createGithubOAuthStandIn();

/** Every token a lookup as the user was made with, in order. */
const userLookups: Array<string | null> = [];
/** Every installation a read of public data was made through, in order. */
const installationReads: string[] = [];
/** Runs as a lookup as the user starts, before GitHub answers it. */
let onUserLookup: (() => Promise<void>) | null = null;

/**
 * Behaves like real GitHub. The login token asks only for read:user and
 * user:email, with no repo scope, so it sees public repositories and nothing
 * else: GitHub answers 404 for a private one. An installation sees the
 * private repositories it was granted, and every public one: public metadata
 * is readable with any token. A login token GitHub no longer accepts (expired
 * eight hours after issue, or revoked) is a 401 on every request, which the
 * real client reports as GithubUserTokenRejectedError. An installation GitHub
 * no longer knows gets no token, which the real client reports as
 * GithubInstallationUnavailableError when it reads public data through it.
 */
const fakeGithub: GithubClient = {
  getRepo: async (reader, owner, repo) => {
    if ("installationId" in reader) {
      installationReads.push(reader.installationId);
      const granted = GRANTS[reader.installationId];
      if (!granted) {
        throw new GithubInstallationUnavailableError(
          `GitHub minted no token for installation ${reader.installationId} (404).`,
        );
      }
      const found = find(`${owner}/${repo}`);
      return found?.visibility === "public" || granted.includes(`${owner}/${repo}`) ? found : null;
    }
    const token = reader.userToken;
    userLookups.push(token);
    await onUserLookup?.();
    if (token !== null && !githubOAuth.accepts(token)) {
      throw new GithubUserTokenRejectedError("GitHub refused the signed-in user's token (401).");
    }
    const found = find(`${owner}/${repo}`);
    return found?.visibility === "public" ? found : null;
  },
  getRepoAsInstallation: (installationId, owner, repo) => {
    const fullName = `${owner}/${repo}`;
    const found = find(fullName);
    const granted = GRANTS[installationId]?.includes(fullName) ?? false;
    return Promise.resolve(found?.visibility === "public" || granted ? found : null);
  },
  getUserByLogin: () => Promise.resolve(null),
  getInstallationAccount: () => Promise.resolve({ login: "acme" }),
  mintInstallationToken: () => Promise.resolve("ghs_faketoken"),
};

/** Every start the API asked for, in order. */
const starts: MemberGenerationInput[] = [];
/** No worker runs in this file, so a started run never finishes. */
const running = new Set<string>();

/**
 * Answers as createGenerationStarter does against Temporal: the (org, repo)
 * workflow id, and started: false while a run with that id is still running.
 */
const fakeStarter: GenerationStarter = {
  start: (input) => {
    starts.push(input);
    const workflowId = generationWorkflowId(input.orgId, input.repoId);
    const started = !running.has(workflowId);
    running.add(workflowId);
    return Promise.resolve({ workflowId, started });
  },
};

function appFor(userId: string | null, generation: GenerationStarter | null = fakeStarter) {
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
    getSession: () => Promise.resolve(userId ? { user: { id: userId } } : null),
  });
}

async function add(
  orgId: string,
  ref: string,
  userId: string | null = memberOf(orgId),
  generation: GenerationStarter | null = fakeStarter,
) {
  const res = await appFor(userId, generation).request(`/api/orgs/${orgId}/repos`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ref }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function list(orgId: string) {
  const res = await appFor(memberOf(orgId)).request(`/api/orgs/${orgId}/repos`);
  const { repos } = (await res.json()) as { repos: { fullName: string }[] };
  return repos.map((r) => r.fullName).sort();
}

beforeAll(async () => {
  ({ db, close } = setupTestDb());
  await resetTestDb();
  await seedOrganizations([ORG_A, ORG_NONE, ORG_OTHER]);
  for (const [orgId, userId] of Object.entries(MEMBER_OF)) await seedUser(userId, [orgId]);
  await recordInstallation(db, { orgId: ORG_A, installationId: "inst-a", accountLogin: "acme" });
  await recordInstallation(db, {
    orgId: ORG_OTHER,
    installationId: "inst-other",
    accountLogin: "other",
  });
});

afterAll(async () => {
  await close();
});

describe("POST /api/orgs/:orgId/repos — public repositories", () => {
  it("401s without a session", async () => {
    expect((await add(ORG_A, "acme/public-lib", null)).status).toBe(401);
  });

  it("400s on an unparseable reference", async () => {
    expect((await add(ORG_A, "https://gitlab.com/a/b")).status).toBe(400);
  });

  it("adds a public repo with no installation at all", async () => {
    const { status, body } = await add(ORG_NONE, "https://github.com/acme/public-lib");
    expect(status).toBe(201);
    expect(body).toMatchObject({ fullName: "acme/public-lib", visibility: "public" });
  });

  it("is idempotent when the same repo is added twice", async () => {
    expect((await add(ORG_NONE, "acme/public-lib")).status).toBe(200);
  });

  it("refuses a public repo above the size guardrail", async () => {
    expect((await add(ORG_NONE, "acme/huge")).status).toBe(413);
  });
});

describe("POST /api/orgs/:orgId/repos — private repositories", () => {
  it("adds a private repo through the org's own installation", async () => {
    const { status, body } = await add(ORG_A, "acme/secret");
    expect(status).toBe(201);
    expect(body).toMatchObject({ fullName: "acme/secret", visibility: "private" });
  });

  it("applies the size guardrail to a private repo too", async () => {
    expect((await add(ORG_A, "acme/huge-secret")).status).toBe(413);
  });

  it("404s when the org's installation was not granted the repo", async () => {
    const { status, body } = await add(ORG_A, "acme/ungranted");
    expect(status).toBe(404);
    expect(body.error).toBe("not_found");
    expect(body.message).toMatch(/installation/i);
  });

  it("409s for a private repo when the org has no installation", async () => {
    const { status, body } = await add(ORG_NONE, "acme/secret");
    expect(status).toBe(409);
    expect(body.error).toBe("installation_required");
    expect(body.message).toMatch(/install the GitHub App/);
  });

  it("never borrows another org's installation", async () => {
    // ORG_OTHER's own installation lacks the grant; inst-a, which has it,
    // belongs to ORG_A and must not be consulted.
    expect((await add(ORG_OTHER, "acme/secret")).status).toBe(404);
  });

  it("cannot tell a missing repo from a private one without an installation", async () => {
    // GitHub's 404 is the same for both, so with no installation the answer is
    // 409 — the message also says to check the name. With one, it is a 404.
    expect((await add(ORG_NONE, "acme/ghost")).status).toBe(409);
    expect((await add(ORG_A, "acme/ghost")).status).toBe(404);
  });
});

describe("GET /api/orgs/:orgId/repos", () => {
  it("lists only each org's own repos", async () => {
    expect(await list(ORG_A)).toEqual(["acme/secret"]);
    expect(await list(ORG_NONE)).toEqual(["acme/public-lib"]);
    expect(await list(ORG_OTHER)).toEqual([]);
  });
});

/** An org's workspace entries, as GET /repos returns them. */
async function entries(orgId: string) {
  const res = await appFor(memberOf(orgId)).request(`/api/orgs/${orgId}/repos`);
  return ((await res.json()) as { repos: Record<string, unknown>[] }).repos;
}

describe("POST /api/orgs/:orgId/repos — generation", () => {
  beforeEach(() => {
    starts.length = 0;
  });

  it("starts a generation of the added repo and returns its id", async () => {
    const { status, body } = await add(ORG_OTHER, "acme/public-lib");
    expect(status).toBe(201);
    const repoId = body.repoId as string;
    expect(starts).toEqual([{ orgId: ORG_OTHER, repoId, trigger: "add", userId: USER_OTHER }]);
    expect(body.generation).toEqual({
      workflowId: generationWorkflowId(ORG_OTHER, repoId),
      started: true,
    });
  });

  it("starts one on a re-add too, which joins the run in progress", async () => {
    const { status, body } = await add(ORG_OTHER, "acme/public-lib");
    expect(status).toBe(200);
    expect(starts).toHaveLength(1);
    expect(body.generation).toMatchObject({ started: false });
  });

  it("starts nothing when the add fails", async () => {
    expect((await add(ORG_OTHER, "acme/huge")).status).toBe(413);
    expect(starts).toEqual([]);
  });

  it("adds without generating when no starter is configured", async () => {
    const { status, body } = await add(ORG_NONE, "acme/public-lib", USER_NONE, null);
    expect(status).toBe(200);
    expect(body.generation).toBeNull();
  });

  it("still answers the add when the generation cannot start", async () => {
    const unreachable: GenerationStarter = {
      start: () => Promise.reject(new Error("Failed to start Workflow")),
    };
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { status, body } = await add(ORG_NONE, "acme/public-lib", USER_NONE, unreachable);
      expect(status).toBe(200);
      expect(body).toMatchObject({ fullName: "acme/public-lib", generation: null });
      expect(logged).toHaveBeenCalledOnce();
    } finally {
      logged.mockRestore();
    }
  });
});

describe("POST /api/orgs/:orgId/repos — re-adding", () => {
  it("resets a broken workspace entry to active", async () => {
    // What preflight does when the grant is revoked.
    await withOrgContext(db, ORG_A, (tx) =>
      tx.execute(sql`UPDATE workspace_repos SET status = 'broken'`),
    );
    expect(await entries(ORG_A)).toMatchObject([{ fullName: "acme/secret", status: "broken" }]);

    expect((await add(ORG_A, "acme/secret")).status).toBe(200);
    expect(await entries(ORG_A)).toMatchObject([{ fullName: "acme/secret", status: "active" }]);
  });

  it("records a rename but leaves a visibility change to preflight", async () => {
    // As stored before the repository was renamed and made public on GitHub.
    await db.execute(sql`
      UPDATE repos SET full_name = 'acme/old-name', default_branch = 'master', visibility = 'private'
      WHERE github_id = '1001'
    `);

    expect((await add(ORG_NONE, "acme/public-lib")).status).toBe(200);
    expect(await entries(ORG_NONE)).toMatchObject([
      { fullName: "acme/public-lib", defaultBranch: "main", visibility: "private" },
    ]);
  });
});

describe("POST /api/orgs/:orgId/repos — the GitHub sign-in", () => {
  /** Its own Organization and member, so no earlier add answers for these. */
  const ORG_SIGN_IN = "org_add_repo_sign_in";
  const SIGNED_IN = "user_add_repo_signed_in";
  const HOUR = 3_600_000;
  const REAUTH = {
    error: "github_reauth",
    message: "Your GitHub sign-in has expired. Sign in with GitHub again.",
  };

  /** The access token stored for SIGNED_IN now. */
  async function storedTokens() {
    const rows = await db.execute<{ access_token: string; refresh_token: string | null }>(
      sql`SELECT access_token, refresh_token FROM account WHERE user_id = ${SIGNED_IN}`,
    );
    return rows[0];
  }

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

  beforeAll(async () => {
    await seedOrganizations([ORG_SIGN_IN]);
    await seedUser(SIGNED_IN, [ORG_SIGN_IN]);
  });

  beforeEach(() => {
    userLookups.length = 0;
    installationReads.length = 0;
    starts.length = 0;
    githubOAuth.requests.length = 0;
    onUserLookup = null;
    platformInstallationId = null;
  });

  afterAll(() => {
    platformInstallationId = null;
  });

  it("uses a sign-in that has not expired as is", async () => {
    const tokens = githubOAuth.signIn();
    await seedGithubAccount(SIGNED_IN, {
      ...tokens,
      accessTokenExpiresAt: new Date(Date.now() + 2 * HOUR),
    });

    const { status } = await add(ORG_SIGN_IN, "acme/public-lib", SIGNED_IN);

    expect(status).toBe(201);
    expect(userLookups).toEqual([tokens.accessToken]);
    expect(githubOAuth.requests).toEqual([]);
  });

  it("refreshes an expired sign-in and stores it before the lookup reads as the user", async () => {
    const tokens = githubOAuth.signIn();
    githubOAuth.expire(tokens.accessToken);
    await seedGithubAccount(SIGNED_IN, {
      ...tokens,
      accessTokenExpiresAt: new Date(Date.now() - HOUR),
    });
    let storedAtLookup: Awaited<ReturnType<typeof storedTokens>> | undefined;
    onUserLookup = async () => {
      storedAtLookup = await storedTokens();
    };

    const { status, body } = await add(ORG_SIGN_IN, "acme/huge", SIGNED_IN);

    // The lookup ran with the new token (the old one would be GitHub's 401) and went on to
    // the size Guardrail.
    expect(status).toBe(413);
    expect(body.error).toBe("too_large");
    expect(githubOAuth.requests).toHaveLength(1);
    const [token] = userLookups;
    expect(token).not.toBe(tokens.accessToken);
    expect(githubOAuth.accepts(token ?? null)).toBe(true);
    expect(storedAtLookup?.access_token).toBe(token);
    expect(storedAtLookup?.refresh_token).not.toBe(tokens.refreshToken);
    expect(storedAtLookup?.refresh_token).toMatch(/^ghr_/);
  });

  it("answers 401 github_reauth when GitHub will not refresh the sign-in", async () => {
    await seedGithubAccount(SIGNED_IN, {
      accessToken: "gho_expired_sign_in",
      accessTokenExpiresAt: new Date(Date.now() - HOUR),
      refreshToken: "ghr_already_spent",
    });
    let response: { status: number; body: Record<string, unknown> } | undefined;

    const logs = await capturingLogs(async () => {
      response = await add(ORG_SIGN_IN, "acme/huge-secret", SIGNED_IN);
    });

    expect(response).toEqual({ status: 401, body: REAUTH });
    // Refused before any lookup: nothing was read with the dead token, nothing started.
    expect(userLookups).toEqual([]);
    expect(starts).toEqual([]);
    for (const secret of ["gho_expired_sign_in", "ghr_already_spent", OAUTH_APP.clientSecret]) {
      expect(logs).not.toContain(secret);
    }
  });

  it("renews the sign-in once and reads again when GitHub refuses the token it is shown", async () => {
    // Refused by GitHub although its stored expiry is hours away: a copy of the database spent
    // the refresh token that came with it and was then refreshed again here, or GitHub revoked
    // the token. The refresh token stored with it still works.
    const tokens = githubOAuth.signIn();
    githubOAuth.expire(tokens.accessToken);
    await seedGithubAccount(SIGNED_IN, {
      ...tokens,
      accessTokenExpiresAt: new Date(Date.now() + 2 * HOUR),
    });

    const { status, body } = await add(ORG_SIGN_IN, "acme/huge", SIGNED_IN);

    // The second lookup ran with the renewed token and went on to the size Guardrail.
    expect(status).toBe(413);
    expect(body.error).toBe("too_large");
    expect(githubOAuth.requests).toHaveLength(1);
    expect(userLookups).toHaveLength(2);
    expect(userLookups[0]).toBe(tokens.accessToken);
    expect(githubOAuth.accepts(userLookups[1] ?? null)).toBe(true);
    expect((await storedTokens())?.access_token).toBe(userLookups[1]);
  });

  it("answers 401 github_reauth when GitHub refuses the token it is shown and will not renew it", async () => {
    // The incident: a copy of the database renewed the sign-in first, so this row holds a token
    // GitHub refuses and a refresh token it already spent.
    await seedGithubAccount(SIGNED_IN, {
      accessToken: "gho_refused_sign_in",
      accessTokenExpiresAt: new Date(Date.now() + 2 * HOUR),
      refreshToken: "ghr_spent_by_a_copy",
    });
    githubOAuth.expire("gho_refused_sign_in");
    let response: { status: number; body: Record<string, unknown> } | undefined;

    const logs = await capturingLogs(async () => {
      response = await add(ORG_SIGN_IN, "acme/huge-secret", SIGNED_IN);
    });

    expect(response).toEqual({ status: 401, body: REAUTH });
    expect(userLookups).toEqual(["gho_refused_sign_in"]);
    expect(githubOAuth.requests).toHaveLength(1);
    expect(starts).toEqual([]);
    for (const secret of ["gho_refused_sign_in", "ghr_spent_by_a_copy", OAUTH_APP.clientSecret]) {
      expect(logs).not.toContain(secret);
    }
  });

  it("reads a public repository through Clavis's own installation, never with the member's sign-in", async () => {
    // A sign-in GitHub will not renew does not matter here: the member's token is not needed.
    await seedGithubAccount(SIGNED_IN, {
      accessToken: "gho_expired_sign_in",
      accessTokenExpiresAt: new Date(Date.now() - HOUR),
      refreshToken: "ghr_already_spent",
    });
    platformInstallationId = "inst-platform";

    const { status, body } = await add(ORG_SIGN_IN, "acme/via-platform", SIGNED_IN);

    expect(status).toBe(201);
    expect(body).toMatchObject({ fullName: "acme/via-platform", visibility: "public" });
    expect(installationReads).toEqual(["inst-platform"]);
    expect(userLookups).toEqual([]);
    expect(githubOAuth.requests).toEqual([]);
  });

  it("never adds a private repository through Clavis's own installation", async () => {
    // Granted to the platform installation, so GitHub shows it to that installation's token, but
    // no Organization may reach it: only its own installation can bring a private repository in.
    platformInstallationId = "inst-platform";

    const withoutInstallation = await add(ORG_SIGN_IN, "clavis/internal", SIGNED_IN);
    const withAnother = await add(ORG_OTHER, "clavis/internal");

    expect(withoutInstallation.status).toBe(409);
    expect(withoutInstallation.body.error).toBe("installation_required");
    expect(withAnother.status).toBe(404);
    expect(withAnother.body.error).toBe("not_found");
    expect(userLookups).toEqual([]);
  });

  it("reads through the Organization's own installation when no platform installation is set", async () => {
    const { status } = await add(ORG_OTHER, "acme/via-org-installation");

    expect(status).toBe(201);
    expect(installationReads).toEqual(["inst-other"]);
    expect(userLookups).toEqual([]);
  });

  it("falls back to the member's sign-in when GitHub mints no token for the platform installation", async () => {
    const tokens = githubOAuth.signIn();
    await seedGithubAccount(SIGNED_IN, {
      ...tokens,
      accessTokenExpiresAt: new Date(Date.now() + 2 * HOUR),
    });
    platformInstallationId = "inst-uninstalled";
    let response: { status: number; body: Record<string, unknown> } | undefined;

    const logs = await capturingLogs(async () => {
      response = await add(ORG_SIGN_IN, "acme/huge", SIGNED_IN);
    });

    expect(response?.status).toBe(413);
    expect(installationReads).toEqual(["inst-uninstalled"]);
    expect(userLookups).toEqual([tokens.accessToken]);
    expect(logs).toContain("inst-uninstalled");
    for (const secret of [tokens.accessToken, tokens.refreshToken, OAUTH_APP.clientSecret]) {
      expect(logs).not.toContain(secret);
    }
  });
});

describe("POST /api/orgs/:orgId/repos — GitHub's description, language and stars", () => {
  /** What the `repos` row holds of GitHub's own words about the repository. */
  async function described(githubId: string) {
    const [row] = await db
      .select({ description: repos.description, language: repos.language, stars: repos.stars })
      .from(repos)
      .where(eq(repos.githubId, githubId));
    return row;
  }

  it("writes them into a new row, and leaves them out of the add's body", async () => {
    const { status, body } = await add(ORG_NONE, "acme/described");

    expect(status).toBe(201);
    expect(await described("1006")).toEqual({
      description: "Type guards for JavaScript values.",
      language: "TypeScript",
      stars: 1_700,
    });
    expect(body).not.toHaveProperty("description");
    expect(repoAdded.parse(body)).toEqual(body);
  });

  it("brings them up to date at a re-add, GitHub's nulls included", async () => {
    Object.assign(find("acme/described")!, { description: null, language: null, stars: 1_800 });

    expect((await add(ORG_NONE, "acme/described")).status).toBe(200);
    expect(await described("1006")).toEqual({ description: null, language: null, stars: 1_800 });
  });

  it("records none for a private repository added through an installation", async () => {
    expect(find("acme/described-secret")?.description).toBe(
      "Billing jobs for the internal ledger.",
    );

    expect((await add(ORG_A, "acme/described-secret")).status).toBe(201);
    expect(await described("1007")).toEqual({ description: null, language: null, stars: null });
  });

  it("clears them when GitHub says the repository is now private, and leaves visibility to preflight", async () => {
    expect((await add(ORG_A, "acme/going-private")).status).toBe(201);
    expect(await described("1008")).toEqual({
      description: "A public parser.",
      language: "Rust",
      stars: 40,
    });
    // Renamed, given a new default branch and new words, and made private; still granted.
    Object.assign(find("acme/going-private")!, {
      fullName: "acme/now-private",
      visibility: "private",
      defaultBranch: "trunk",
      description: "The parser's private successor.",
      language: "Go",
      stars: 41,
    });
    GRANTS["inst-a"]!.push("acme/now-private");

    expect((await add(ORG_A, "acme/now-private")).status).toBe(200);
    const [row] = await db
      .select({
        fullName: repos.fullName,
        defaultBranch: repos.defaultBranch,
        visibility: repos.visibility,
      })
      .from(repos)
      .where(eq(repos.githubId, "1008"));
    expect(row).toEqual({
      fullName: "acme/now-private",
      defaultBranch: "trunk",
      visibility: "public",
    });
    expect(await described("1008")).toEqual({ description: null, language: null, stars: null });
  });
});
