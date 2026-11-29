import {
  accountMoved,
  apiError,
  memberList,
  orgInventory,
  pendingInvitation,
} from "@clavis/shared";
import { eq } from "drizzle-orm";
import { RequestError } from "octokit";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getAccountOrganization } from "../src/auth/organizations.js";
import { organization } from "../src/db/auth-schema.js";
import type { Db } from "../src/db/client.js";
import { startRun } from "../src/generation/runs.js";
import {
  GithubInstallationUnavailableError,
  GithubUserTokenRejectedError,
  type GithubClient,
  type GithubReader,
  type GithubUser,
} from "../src/github/client.js";
import { recordInstallation } from "../src/github/installations.js";
import { createApp } from "../src/http/app.js";
import type { GenerationStopper } from "../src/temporal/client.js";
import {
  resetTestDb,
  seedGithubIdentity,
  seedMember,
  seedOrganizations,
  seedUser,
  setupTestDb,
} from "./helpers/test-db.js";
import { insertRepo } from "./helpers/wiki-fixture.js";

const ORG = "org_settings";
const OTHER_ORG = "org_settings_other";
const ADMIN = "user_settings_admin";
const MEMBER = "user_settings_member";
const OUTSIDER = "user_settings_outsider";

/** GitHub's accounts, by username, as `GET /users/{username}` answers. */
const GITHUB_USERS: GithubUser[] = [
  { githubId: "5005", login: "newcomer-gh", type: "User" },
  { githubId: "1002", login: "member-gh", type: "User" },
  { githubId: "9009", login: "acme-inc", type: "Organization" },
];
const ADMIN_TOKEN = "gho_admin";
/** The admin's token once renewed. */
const RENEWED_ADMIN_TOKEN = "gho_admin_renewed";
/** Clavis's own installation, which reads public data for every Organization when configured. */
const PLATFORM_INSTALLATION = "inst-platform";
/** ORG's own installation, in the tests that record one. */
const ORG_INSTALLATION = "inst-settings";

let db: Db;
let close: () => Promise<void>;
const stop = vi.fn<GenerationStopper["stop"]>();
const lookups: Array<{ reader: GithubReader; login: string }> = [];
let lookupFails: Error | null = null;
/** The user tokens GitHub refuses (401). */
const refusedTokens = new Set<string>();
/** Every time the API asked for the admin's token: undefined, or the token GitHub refused. */
const tokenRequests: Array<{ rejected?: string } | undefined> = [];
/** The installation the API reads public GitHub data through first, or null (unset). */
let platformInstallationId: string | null = null;

const fakeGithub: GithubClient = {
  getRepo: () => Promise.resolve(null),
  getRepoAsInstallation: () => Promise.resolve(null),
  getUserByLogin: (reader, login) => {
    lookups.push({ reader, login });
    if (lookupFails) return Promise.reject(lookupFails);
    if ("installationId" in reader) {
      const known = [PLATFORM_INSTALLATION, ORG_INSTALLATION].includes(reader.installationId);
      if (!known) {
        return Promise.reject(
          new GithubInstallationUnavailableError(
            `GitHub minted no token for installation ${reader.installationId} (404).`,
          ),
        );
      }
    } else if (reader.userToken !== null && refusedTokens.has(reader.userToken)) {
      return Promise.reject(new GithubUserTokenRejectedError("GitHub refused the token (401)."));
    }
    // GitHub matches usernames ignoring case, and answers with its own spelling.
    const found = GITHUB_USERS.find((user) => user.login.toLowerCase() === login.toLowerCase());
    return Promise.resolve(found ?? null);
  },
  getInstallationAccount: () => Promise.resolve(null),
  mintInstallationToken: () => Promise.resolve("ghs_unused"),
};

/** The error Octokit throws when GitHub answers `status`. */
function githubError(status: number) {
  return new RequestError("GitHub said no", status, {
    request: { method: "GET", url: "https://api.github.com/users/x", headers: {} },
  });
}

/** A running Generation of a new public repository of ORG, as the Organization's own. */
async function startGeneration(fullName = "acme/running") {
  const repoId = await insertRepo(db, { fullName, visibility: "public", orgs: [ORG] });
  await startRun(db, {
    orgId: ORG,
    repoId,
    trigger: "add",
    triggeredBy: ADMIN,
    workflowId: `generate-wiki:${ORG}:${repoId}/run`,
    status: "running",
    revisionId: null,
  });
  return repoId;
}

function appFor(userId: string | null, stopper: GenerationStopper | null = { stop }) {
  return createApp({
    auth: null,
    db,
    github: {
      client: fakeGithub,
      slug: "clavis-test",
      maxRepoSizeKb: 2_000_000,
      platformInstallationId,
      // The admin's sign-in: a renewal of a refused token hands out the renewed one.
      userToken: (id, options) => {
        if (id !== ADMIN) return Promise.resolve(null);
        tokenRequests.push(options);
        return Promise.resolve(options?.rejected ? RENEWED_ADMIN_TOKEN : ADMIN_TOKEN);
      },
    },
    generationStopper: stopper,
    getSession: () => Promise.resolve(userId ? { user: { id: userId } } : null),
  });
}

/** A typed JSON request, as the web-app's client sends every write (the CSRF check). */
function send(
  userId: string | null,
  method: string,
  path: string,
  body?: unknown,
  stopper?: GenerationStopper | null,
) {
  return appFor(userId, stopper).request(path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function expectError(res: Response, status: number, error: string) {
  expect(res.status).toBe(status);
  expect(apiError.parse(await res.json()).error).toBe(error);
}

beforeAll(() => {
  ({ db, close } = setupTestDb());
});

beforeEach(async () => {
  await resetTestDb();
  await seedOrganizations([ORG, OTHER_ORG]);
  await seedUser(ADMIN, [ORG]);
  await seedMember(MEMBER, ORG, "member");
  await seedUser(OUTSIDER, [OTHER_ORG]);
  await seedGithubIdentity(MEMBER, "1002");
  lookups.length = 0;
  lookupFails = null;
  refusedTokens.clear();
  tokenRequests.length = 0;
  platformInstallationId = null;
  stop.mockReset();
  stop.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await close();
});

async function invite(githubLogin = "newcomer-gh", role = "member") {
  const res = await send(ADMIN, "POST", `/api/orgs/${ORG}/invitations`, { githubLogin, role });
  expect(res.status).toBe(201);
  return pendingInvitation.parse(await res.json());
}

describe("GET /api/orgs/:orgId/members", () => {
  it("lists the members, and for an admin the pending invitations", async () => {
    const res = await appFor(ADMIN).request(`/api/orgs/${ORG}/members`);
    expect(res.status).toBe(200);
    const list = memberList.parse(await res.json());
    expect(list.canManage).toBe(true);
    expect(list.invitations).toEqual([]);
    expect(list.members.map(({ userId, role, you }) => ({ userId, role, you }))).toEqual([
      { userId: ADMIN, role: "admin", you: true },
      { userId: MEMBER, role: "member", you: false },
    ]);
  });

  it("shows a member the list alone, and is behind the org check", async () => {
    const list = memberList.parse(
      await (await appFor(MEMBER).request(`/api/orgs/${ORG}/members`)).json(),
    );
    expect(list).toMatchObject({ canManage: false, invitations: null });
    expect((await appFor(OUTSIDER).request(`/api/orgs/${ORG}/members`)).status).toBe(403);
    expect((await appFor(null).request(`/api/orgs/${ORG}/members`)).status).toBe(401);
  });
});

describe("PATCH and DELETE /api/orgs/:orgId/members/:userId", () => {
  it("lets an admin change a role and remove a member", async () => {
    expect(
      (await send(ADMIN, "PATCH", `/api/orgs/${ORG}/members/${MEMBER}`, { role: "admin" })).status,
    ).toBe(204);
    expect((await getAccountOrganization(db, MEMBER))?.role).toBe("admin");
    expect((await send(ADMIN, "DELETE", `/api/orgs/${ORG}/members/${MEMBER}`)).status).toBe(204);
    expect((await getAccountOrganization(db, MEMBER))?.id).not.toBe(ORG);
  });

  it("refuses a member, the last admin stepping down, removing oneself and a bad body", async () => {
    await expectError(
      await send(MEMBER, "PATCH", `/api/orgs/${ORG}/members/${MEMBER}`, { role: "admin" }),
      403,
      "forbidden_role",
    );
    await expectError(
      await send(ADMIN, "PATCH", `/api/orgs/${ORG}/members/${ADMIN}`, { role: "member" }),
      409,
      "last_admin",
    );
    await expectError(
      await send(ADMIN, "DELETE", `/api/orgs/${ORG}/members/${ADMIN}`),
      409,
      "self",
    );
    await expectError(
      await send(ADMIN, "PATCH", `/api/orgs/${ORG}/members/${MEMBER}`, { role: "owner" }),
      400,
      "invalid_body",
    );
    await expectError(
      await send(ADMIN, "DELETE", `/api/orgs/${ORG}/members/${OUTSIDER}`),
      404,
      "not_member",
    );
  });
});

describe("POST /api/orgs/:orgId/leave", () => {
  it("moves a member to a new Organization of their own", async () => {
    const res = await send(MEMBER, "POST", `/api/orgs/${ORG}/leave`);
    expect(res.status).toBe(200);
    const { organization: mine } = accountMoved.parse(await res.json());
    expect(mine).toMatchObject({ role: "admin" });
    expect(await getAccountOrganization(db, MEMBER)).toEqual(mine);
  });

  it("refuses the last admin and the only member", async () => {
    await expectError(await send(ADMIN, "POST", `/api/orgs/${ORG}/leave`), 409, "last_admin");
    await expectError(
      await send(OUTSIDER, "POST", `/api/orgs/${OTHER_ORG}/leave`),
      409,
      "only_member",
    );
  });
});

describe("PATCH /api/orgs/:orgId", () => {
  it("lets an admin rename the Organization, trimmed", async () => {
    const res = await send(ADMIN, "PATCH", `/api/orgs/${ORG}`, { name: "  Acme Widgets  " });
    expect(res.status).toBe(200);
    expect(accountMoved.parse(await res.json()).organization).toMatchObject({
      id: ORG,
      name: "Acme Widgets",
    });
  });

  it("refuses a member and a name that is empty or too long", async () => {
    await expectError(
      await send(MEMBER, "PATCH", `/api/orgs/${ORG}`, { name: "Mine" }),
      403,
      "forbidden_role",
    );
    for (const name of ["", "   ", "x".repeat(101), "two\nlines", "nul\u0000"]) {
      await expectError(
        await send(ADMIN, "PATCH", `/api/orgs/${ORG}`, { name }),
        400,
        "invalid_body",
      );
    }
  });
});

describe("GET /api/orgs/:orgId/deletion", () => {
  it("tells an admin what deleting deletes, and refuses a member", async () => {
    const res = await appFor(ADMIN).request(`/api/orgs/${ORG}/deletion`);
    expect(orgInventory.parse(await res.json())).toMatchObject({ members: 2, repositories: 0 });
    await expectError(
      await appFor(MEMBER).request(`/api/orgs/${ORG}/deletion`),
      403,
      "forbidden_role",
    );
  });
});

describe("DELETE /api/orgs/:orgId", () => {
  it("deletes the Organization once its name is typed, and moves its members", async () => {
    await expectError(
      await send(ADMIN, "DELETE", `/api/orgs/${ORG}`, { confirm: "not it" }),
      422,
      "confirmation_required",
    );
    await expectError(
      await send(MEMBER, "DELETE", `/api/orgs/${ORG}`, { confirm: ORG }),
      403,
      "forbidden_role",
    );

    const res = await send(ADMIN, "DELETE", `/api/orgs/${ORG}`, { confirm: ORG });
    expect(res.status).toBe(200);
    const { organization: mine } = accountMoved.parse(await res.json());
    expect(await getAccountOrganization(db, ADMIN)).toEqual(mine);
    expect(await db.select().from(organization).where(eq(organization.id, ORG))).toEqual([]);
    expect((await getAccountOrganization(db, MEMBER))?.id).not.toBe(ORG);
    expect(stop).not.toHaveBeenCalled();
  });

  it("stops the Organization's running Generations first, and deletes nothing when it cannot", async () => {
    const repoId = await startGeneration();

    stop.mockRejectedValueOnce(new Error("Temporal is down"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    await expectError(
      await send(ADMIN, "DELETE", `/api/orgs/${ORG}`, { confirm: ORG }),
      503,
      "generations_not_stopped",
    );
    await expectError(
      await send(ADMIN, "DELETE", `/api/orgs/${ORG}`, { confirm: ORG }, null),
      503,
      "generations_not_stopped",
    );
    expect(await db.select().from(organization).where(eq(organization.id, ORG))).toHaveLength(1);

    expect((await send(ADMIN, "DELETE", `/api/orgs/${ORG}`, { confirm: ORG })).status).toBe(200);
    expect(stop).toHaveBeenLastCalledWith(ORG, [repoId]);
  });
});

describe("PATCH and DELETE /api/orgs/:orgId, behind the org check", () => {
  it("answers 401 to no session and 403 to an outsider", async () => {
    for (const [method, body] of [
      ["PATCH", { name: "Mine" }],
      ["DELETE", { confirm: ORG }],
    ] as const) {
      expect((await send(null, method, `/api/orgs/${ORG}`, body)).status).toBe(401);
      expect((await send(OUTSIDER, method, `/api/orgs/${ORG}`, body)).status).toBe(403);
    }
    expect(stop).not.toHaveBeenCalled();
  });
});

describe("DELETE /api/orgs/:orgId, stopping", () => {
  it("stops nothing for a member, or for a name wrongly confirmed", async () => {
    await startGeneration();
    await expectError(
      await send(MEMBER, "DELETE", `/api/orgs/${ORG}`, { confirm: ORG }),
      403,
      "forbidden_role",
    );
    await expectError(
      await send(ADMIN, "DELETE", `/api/orgs/${ORG}`, { confirm: "not it" }),
      422,
      "confirmation_required",
    );
    await expectError(await send(ADMIN, "DELETE", `/api/orgs/${ORG}`), 400, "invalid_body");
    expect(stop).not.toHaveBeenCalled();
  });

  it("stops a Workspace repository with no running run too, before and after the deletion", async () => {
    const repoId = await insertRepo(db, {
      fullName: "acme/starting",
      visibility: "public",
      orgs: [ORG],
    });

    expect((await send(ADMIN, "DELETE", `/api/orgs/${ORG}`, { confirm: ORG })).status).toBe(200);

    expect(stop).toHaveBeenCalledTimes(2);
    expect(stop).toHaveBeenNthCalledWith(1, ORG, [repoId]);
    expect(stop).toHaveBeenNthCalledWith(2, ORG, [repoId]);
  });

  it("answers the deletion even when the sweep after it fails", async () => {
    await insertRepo(db, { fullName: "acme/starting", visibility: "public", orgs: [ORG] });
    stop.mockResolvedValueOnce(undefined);
    stop.mockRejectedValueOnce(new Error("Temporal went away"));
    vi.spyOn(console, "error").mockImplementation(() => {});

    expect((await send(ADMIN, "DELETE", `/api/orgs/${ORG}`, { confirm: ORG })).status).toBe(200);
    expect(await db.select().from(organization).where(eq(organization.id, ORG))).toEqual([]);
  });
});

describe("POST /api/orgs/:orgId/invitations, when GitHub cannot answer", () => {
  it("answers github_busy for a rate limit, an outage and a network error", async () => {
    for (const status of [403, 429, 500, 502]) {
      lookupFails = githubError(status);
      await expectError(
        await send(ADMIN, "POST", `/api/orgs/${ORG}/invitations`, {
          githubLogin: "newcomer-gh",
          role: "member",
        }),
        503,
        "github_busy",
      );
    }
  });

  it("answers github_unavailable when the server has no GitHub", async () => {
    const app = createApp({
      auth: null,
      db,
      getSession: () => Promise.resolve({ user: { id: ADMIN } }),
    });
    const res = await app.request(`/api/orgs/${ORG}/invitations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ githubLogin: "newcomer-gh", role: "member" }),
    });
    await expectError(res, 503, "github_unavailable");
  });
});

describe("POST /api/orgs/:orgId/invitations", () => {
  it("resolves the username on GitHub with the admin's own token and invites that account", async () => {
    const invitation = await invite("Newcomer-GH", "admin");
    expect(invitation).toMatchObject({
      githubLogin: "newcomer-gh",
      role: "admin",
      inviterName: ADMIN,
    });
    expect(lookups).toEqual([{ reader: { userToken: ADMIN_TOKEN }, login: "Newcomer-GH" }]);
  });

  it("resolves the username with Clavis's own installation when one is set, never with the admin's token", async () => {
    platformInstallationId = PLATFORM_INSTALLATION;

    await invite("Newcomer-GH");

    expect(lookups).toEqual([
      { reader: { installationId: PLATFORM_INSTALLATION }, login: "Newcomer-GH" },
    ]);
    expect(tokenRequests).toEqual([]);
  });

  it("resolves the username with the Organization's own installation when no platform one is set", async () => {
    await recordInstallation(db, {
      orgId: ORG,
      installationId: ORG_INSTALLATION,
      accountLogin: "acme",
    });

    await invite("Newcomer-GH");

    expect(lookups).toEqual([
      { reader: { installationId: ORG_INSTALLATION }, login: "Newcomer-GH" },
    ]);
    expect(tokenRequests).toEqual([]);
  });

  it("renews the admin's token once and asks GitHub again when GitHub refuses it", async () => {
    refusedTokens.add(ADMIN_TOKEN);

    await invite("Newcomer-GH");

    expect(lookups).toEqual([
      { reader: { userToken: ADMIN_TOKEN }, login: "Newcomer-GH" },
      { reader: { userToken: RENEWED_ADMIN_TOKEN }, login: "Newcomer-GH" },
    ]);
    expect(tokenRequests).toEqual([undefined, { rejected: ADMIN_TOKEN }]);
  });

  it("refuses an unknown username, a GitHub organization and a member already here", async () => {
    const post = (githubLogin: string) =>
      send(ADMIN, "POST", `/api/orgs/${ORG}/invitations`, { githubLogin, role: "member" });
    await expectError(await post("nobody-here"), 404, "unknown_github_user");
    await expectError(await post("acme-inc"), 422, "not_a_person");
    await expectError(await post("member-gh"), 409, "already_member");
    await expectError(await post("not a login"), 400, "invalid_body");
  });

  it("refuses a member before asking GitHub", async () => {
    await expectError(
      await send(MEMBER, "POST", `/api/orgs/${ORG}/invitations`, {
        githubLogin: "newcomer-gh",
        role: "member",
      }),
      403,
      "forbidden_role",
    );
    expect(lookups).toEqual([]);
  });

  it("asks the admin to sign in again when GitHub refuses their token, renewed too", async () => {
    refusedTokens.add(ADMIN_TOKEN);
    refusedTokens.add(RENEWED_ADMIN_TOKEN);
    await expectError(
      await send(ADMIN, "POST", `/api/orgs/${ORG}/invitations`, {
        githubLogin: "newcomer-gh",
        role: "member",
      }),
      401,
      "github_reauth",
    );
    expect(lookups).toHaveLength(2);
  });
});

describe("DELETE /api/orgs/:orgId/invitations/:invitationId", () => {
  it("lets an admin cancel, and refuses a member", async () => {
    const { id } = await invite();
    await expectError(
      await send(MEMBER, "DELETE", `/api/orgs/${ORG}/invitations/${id}`),
      403,
      "forbidden_role",
    );
    expect((await send(ADMIN, "DELETE", `/api/orgs/${ORG}/invitations/${id}`)).status).toBe(204);
    await expectError(
      await send(ADMIN, "DELETE", `/api/orgs/${ORG}/invitations/${id}`),
      404,
      "no_invitation",
    );
    const list = memberList.parse(
      await (await appFor(ADMIN).request(`/api/orgs/${ORG}/members`)).json(),
    );
    expect(list.invitations).toEqual([]);
  });
});
