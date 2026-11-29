import {
  accountMoved,
  accountView,
  apiError,
  invitationReview,
  pendingInvitation,
} from "@clavis/shared";
import { startRun } from "../src/generation/runs.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getAccountOrganization } from "../src/auth/organizations.js";
import type { Db } from "../src/db/client.js";
import type { GithubClient, GithubUser } from "../src/github/client.js";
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

const ORG = "org_account";
const ADMIN = "user_account_admin";
const MEMBER = "user_account_member";
/** A GitHub account that signed in, with no Organization yet. */
const NEWCOMER = "user_account_newcomer";
const NEWCOMER_GITHUB: GithubUser = { githubId: "5005", login: "newcomer-gh", type: "User" };
/** Another account, for the members the tests add to the account's own Organization. */
const OTHER = "user_account_other";
const ADMIN_TOKEN = "gho_admin";

let db: Db;
let close: () => Promise<void>;
const stop = vi.fn<GenerationStopper["stop"]>();

const fakeGithub: GithubClient = {
  getRepo: () => Promise.resolve(null),
  getRepoAsInstallation: () => Promise.resolve(null),
  getInstallationAccount: () => Promise.resolve(null),
  mintInstallationToken: () => Promise.resolve("ghs_unused"),
  // The only GitHub account the tests invite.
  getUserByLogin: (_token, login) =>
    Promise.resolve(login === NEWCOMER_GITHUB.login ? NEWCOMER_GITHUB : null),
};

function appFor(userId: string | null) {
  return createApp({
    auth: null,
    db,
    github: {
      client: fakeGithub,
      slug: "clavis-test",
      maxRepoSizeKb: 2_000_000,
      platformInstallationId: null,
      userToken: (id) => Promise.resolve(id === ADMIN ? ADMIN_TOKEN : null),
    },
    generationStopper: { stop },
    getSession: () => Promise.resolve(userId ? { user: { id: userId } } : null),
  });
}

function send(userId: string | null, method: string, path: string, body?: unknown) {
  return appFor(userId).request(path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function expectError(res: Response, status: number, error: string) {
  expect(res.status).toBe(status);
  expect(apiError.parse(await res.json()).error).toBe(error);
}

async function invite(githubLogin = "newcomer-gh", role = "member") {
  const res = await send(ADMIN, "POST", `/api/orgs/${ORG}/invitations`, { githubLogin, role });
  expect(res.status).toBe(201);
  return pendingInvitation.parse(await res.json());
}

/** The newcomer's own Organization, holding a repository and a running Generation. */
async function ownOrganizationWithContent() {
  const own = (await account(NEWCOMER)).organization!;
  const repoId = await insertRepo(db, {
    fullName: "acme/own",
    visibility: "public",
    orgs: [own.id],
  });
  await startRun(db, {
    orgId: own.id,
    repoId,
    trigger: "add",
    triggeredBy: NEWCOMER,
    workflowId: `generate-wiki:${own.id}:${repoId}/run`,
    status: "running",
    revisionId: null,
  });
  return { own, repoId };
}

async function account(userId: string) {
  const res = await appFor(userId).request("/api/account");
  expect(res.status).toBe(200);
  return accountView.parse(await res.json());
}

beforeAll(() => {
  ({ db, close } = setupTestDb());
});

beforeEach(async () => {
  await resetTestDb();
  await seedOrganizations([ORG]);
  await seedUser(ADMIN, [ORG]);
  await seedMember(MEMBER, ORG, "member");
  await seedUser(NEWCOMER);
  await seedGithubIdentity(MEMBER, "1002");
  await seedGithubIdentity(NEWCOMER, NEWCOMER_GITHUB.githubId);
  stop.mockReset();
  stop.mockResolvedValue(undefined);
});

afterAll(async () => {
  await close();
});

describe("GET /api/account", () => {
  it("is 401 signed out", async () => {
    expect((await appFor(null).request("/api/account")).status).toBe(401);
  });

  it("creates an account's own Organization at its first sign-in, when no invitation waits", async () => {
    const first = await account(NEWCOMER);
    expect(first.organization).toMatchObject({ role: "admin" });
    expect(first.invitations).toEqual([]);
    expect((await account(NEWCOMER)).organization).toEqual(first.organization);
  });

  it("lists the waiting invitations beside an Organization the account already has", async () => {
    const own = (await account(NEWCOMER)).organization;
    const invitation = await invite();
    const view = await account(NEWCOMER);
    expect(view.organization).toEqual(own);
    expect(view.invitations.map((open) => open.id)).toEqual([invitation.id]);
  });

  it("offers waiting invitations before any Organization is made", async () => {
    const invitation = await invite();
    expect(await account(NEWCOMER)).toEqual({
      organization: null,
      invitations: [
        {
          id: invitation.id,
          organizationName: ORG,
          role: "member",
          inviterName: ADMIN,
          expiresAt: invitation.expiresAt,
        },
      ],
    });
  });
});

describe("the invitations of the signed-in account", () => {
  it("is 401 signed out, on every route", async () => {
    const { id } = await invite();
    const base = `/api/account/invitations/${id}`;
    expect((await appFor(null).request(base)).status).toBe(401);
    expect((await send(null, "POST", `${base}/accept`, {})).status).toBe(401);
    expect((await send(null, "POST", `${base}/decline`)).status).toBe(401);
  });

  it("refuses a body that is not a confirmation", async () => {
    const { id } = await invite();
    for (const body of [{ confirm: 5 }, { confirm: "x", extra: true }]) {
      await expectError(
        await send(NEWCOMER, "POST", `/api/account/invitations/${id}/accept`, body),
        400,
        "invalid_body",
      );
    }
    expect((await account(NEWCOMER)).invitations).toHaveLength(1);
  });

  it("refuses the last admin of an Organization with other members", async () => {
    const own = (await account(NEWCOMER)).organization!;
    await seedMember(OTHER, own.id, "member");
    const { id } = await invite();
    await expectError(
      await send(NEWCOMER, "POST", `/api/account/invitations/${id}/accept`, {}),
      409,
      "last_admin",
    );
    expect((await getAccountOrganization(db, NEWCOMER))?.id).toBe(own.id);
  });

  it("says what accepting does, then joins", async () => {
    const { id } = await invite();
    const review = invitationReview.parse(
      await (await appFor(NEWCOMER).request(`/api/account/invitations/${id}`)).json(),
    );
    expect(review.outcome).toEqual({ kind: "join" });

    const res = await send(NEWCOMER, "POST", `/api/account/invitations/${id}/accept`, {});
    expect(res.status).toBe(200);
    expect(accountMoved.parse(await res.json()).organization).toEqual({
      id: ORG,
      name: ORG,
      role: "member",
    });
    await expectError(
      await appFor(NEWCOMER).request(`/api/account/invitations/${id}`),
      404,
      "no_invitation",
    );
  });

  it("is not another account's to read, accept or decline", async () => {
    const { id } = await invite();
    await expectError(
      await appFor(MEMBER).request(`/api/account/invitations/${id}`),
      404,
      "no_invitation",
    );
    await expectError(
      await send(MEMBER, "POST", `/api/account/invitations/${id}/accept`, {}),
      404,
      "no_invitation",
    );
    await expectError(
      await send(MEMBER, "POST", `/api/account/invitations/${id}/decline`),
      404,
      "no_invitation",
    );
  });

  it("deletes the account's Organization with content only once its name is typed, stopping its Generations before and after", async () => {
    const { own, repoId } = await ownOrganizationWithContent();
    const { id } = await invite();

    const review = invitationReview.parse(
      await (await appFor(NEWCOMER).request(`/api/account/invitations/${id}`)).json(),
    );
    expect(review.outcome).toMatchObject({ kind: "delete", inventory: { repositories: 1 } });
    await expectError(
      await send(NEWCOMER, "POST", `/api/account/invitations/${id}/accept`, {}),
      422,
      "confirmation_required",
    );
    expect(stop).not.toHaveBeenCalled();

    const res = await send(NEWCOMER, "POST", `/api/account/invitations/${id}/accept`, {
      confirm: own.name,
    });
    expect(res.status).toBe(200);
    expect(stop).toHaveBeenCalledTimes(2);
    expect(stop).toHaveBeenNthCalledWith(1, own.id, [repoId]);
    expect(stop).toHaveBeenNthCalledWith(2, own.id, [repoId]);
    expect((await getAccountOrganization(db, NEWCOMER))?.id).toBe(ORG);
  });

  it("deletes nothing when it cannot stop the Generations", async () => {
    const { own } = await ownOrganizationWithContent();
    const { id } = await invite();
    stop.mockRejectedValueOnce(new Error("temporal is down"));
    await expectError(
      await send(NEWCOMER, "POST", `/api/account/invitations/${id}/accept`, { confirm: own.name }),
      503,
      "generations_not_stopped",
    );
    expect((await getAccountOrganization(db, NEWCOMER))?.id).toBe(own.id);
    expect((await account(NEWCOMER)).invitations).toHaveLength(1);
  });

  it("sweeps nothing when what accepting does changed under it: the Organization lives on", async () => {
    const { own } = await ownOrganizationWithContent();
    const { id } = await invite();
    // While its Generations stop, another admin joins the Organization: accepting now leaves it.
    stop.mockImplementationOnce(async () => {
      await seedMember(OTHER, own.id, "admin");
    });
    const res = await send(NEWCOMER, "POST", `/api/account/invitations/${id}/accept`, {
      confirm: own.name,
    });
    expect(res.status).toBe(200);
    expect(stop).toHaveBeenCalledTimes(1);
    expect((await getAccountOrganization(db, OTHER))?.id).toBe(own.id);
    expect((await getAccountOrganization(db, NEWCOMER))?.id).toBe(ORG);
  });

  it("declines, and gives someone new their own Organization once none is left", async () => {
    const { id } = await invite();
    const res = await send(NEWCOMER, "POST", `/api/account/invitations/${id}/decline`);
    expect(res.status).toBe(200);
    expect(accountMoved.parse(await res.json()).organization).toMatchObject({ role: "admin" });
  });

  it("refuses a form-type write from another origin (CSRF)", async () => {
    const { id } = await invite();
    const res = await appFor(NEWCOMER).request(`/api/account/invitations/${id}/decline`, {
      method: "POST",
      headers: { "content-type": "text/plain", origin: "https://evil.example" },
      body: "{}",
    });
    expect(res.status).toBe(403);
    expect((await account(NEWCOMER)).invitations).toHaveLength(1);
  });
});
