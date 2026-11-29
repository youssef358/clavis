import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  apiError,
  generationStarted,
  generationStatus,
  repoAdded,
  workspaceRepoList,
} from "@clavis/shared";
import type { Db } from "../src/db/client.js";
import { startRun } from "../src/generation/runs.js";
import type { GithubClient, GithubRepoMetadata } from "../src/github/client.js";
import { createApp } from "../src/http/app.js";
import { notify } from "../src/notifications/notify.js";
import type { GenerationStarter } from "../src/temporal/client.js";
import { generationWorkflowId } from "../src/temporal/ids.js";
import { resetTestDb, seedOrganizations, seedUser, setupTestDb } from "./helpers/test-db.js";
import { insertRepo, publishWiki } from "./helpers/wiki-fixture.js";

// The Workspace list and the Generation status routes, and the shapes the
// web-app parses on the routes that already existed (add and Refresh).

const ORG = "org_http_workspace";
const OTHER_ORG = "org_http_workspace_other";
const USER = "user_http_workspace";
const OTHER_USER = "user_http_workspace_other";

let db: Db;
let close: () => Promise<void>;

/** Public repositories on this fake GitHub, by full name. */
const world = new Map<string, GithubRepoMetadata>();

/** The login token sees public repositories; this file has no installation. */
const fakeGithub: GithubClient = {
  getRepo: (_reader, owner, repo) => Promise.resolve(world.get(`${owner}/${repo}`) ?? null),
  getRepoAsInstallation: () => Promise.resolve(null),
  getUserByLogin: () => Promise.resolve(null),
  getInstallationAccount: () => Promise.resolve(null),
  mintInstallationToken: () => Promise.reject(new Error("the API never mints a token")),
};

/** Answers as createGenerationStarter does: a second start joins the running one. */
const running = new Set<string>();
const fakeStarter: GenerationStarter = {
  start: (input) => {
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
      platformInstallationId: null,
      // Nobody in this file signed in with GitHub: no account row, so no token.
      userToken: () => Promise.resolve(null),
    },
    generation,
    getSession: () => Promise.resolve(userId ? { user: { id: userId } } : null),
  });
}

function onGithub(name: string): string {
  const fullName = `acme/${name}`;
  world.set(fullName, {
    githubId: String(900_000 + world.size),
    fullName,
    visibility: "public",
    defaultBranch: "main",
    sizeKb: 12,
    cloneUrl: `https://github.com/${fullName}.git`,
    description: null,
    language: null,
    stars: 0,
  });
  return fullName;
}

/** Every write is typed JSON, as the web-app's client sends it (the CSRF check). */
function add(fullName: string, generation: GenerationStarter | null = fakeStarter) {
  return appFor(USER, generation).request(`/api/orgs/${ORG}/repos`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ref: fullName }),
  });
}

function status(repoId: string, userId: string | null = USER, orgId = ORG) {
  return appFor(userId).request(`/api/orgs/${orgId}/repos/${repoId}/generation`);
}

beforeAll(async () => {
  ({ db, close } = setupTestDb());
  await resetTestDb();
  await seedOrganizations([ORG, OTHER_ORG]);
  await seedUser(USER, [ORG]);
  await seedUser(OTHER_USER, [OTHER_ORG]);
});

afterAll(async () => {
  await close();
});

describe("the add and Refresh bodies", () => {
  it("answers an add with the body repoAdded describes, its Generation included", async () => {
    const fullName = onGithub("added");

    const created = await add(fullName);
    expect(created.status).toBe(201);
    const body = repoAdded.parse(await created.json());
    expect(body).toMatchObject({
      fullName,
      generation: { workflowId: generationWorkflowId(ORG, body.repoId), started: true },
    });

    // A re-add joins the running Generation.
    const again = await add(fullName);
    expect(again.status).toBe(200);
    expect(repoAdded.parse(await again.json()).generation).toEqual({
      workflowId: generationWorkflowId(ORG, body.repoId),
      started: false,
    });
  });

  it("answers an add that could start nothing with a null Generation", async () => {
    const created = await add(onGithub("added-offline"), null);
    expect(created.status).toBe(201);
    expect(repoAdded.parse(await created.json()).generation).toBeNull();
  });

  it("answers a Refresh with the body generationStarted describes", async () => {
    const created = await add(onGithub("refreshed"), null);
    const { repoId } = repoAdded.parse(await created.json());

    const res = await appFor(USER).request(`/api/orgs/${ORG}/repos/${repoId}/refresh`, {
      method: "POST",
      headers: { "content-type": "application/json" },
    });
    expect(res.status).toBe(202);
    expect(generationStarted.parse(await res.json())).toEqual({
      workflowId: generationWorkflowId(ORG, repoId),
      started: true,
    });
  });
});

describe("GET /api/orgs/:orgId/repos", () => {
  it("lists the Workspace in the shape the web-app parses", async () => {
    const repoId = await insertRepo(db, {
      fullName: "acme/listed",
      visibility: "public",
      orgs: [ORG],
    });
    await publishWiki(db, { repoId, orgId: null });

    const res = await appFor(USER).request(`/api/orgs/${ORG}/repos`);
    expect(res.status).toBe(200);
    const body: unknown = await res.json();
    const { repos } = workspaceRepoList.parse(body);
    expect(workspaceRepoList.parse(body)).toEqual(body);
    // The adds above plus this one, by name; only this one serves a wiki.
    expect(repos.map((repo) => repo.fullName)).toEqual([
      "acme/added",
      "acme/added-offline",
      "acme/listed",
      "acme/refreshed",
    ]);
    expect(repos.find((repo) => repo.repoId === repoId)?.wiki?.scope).toBe("public");
    expect(repos.filter((repo) => repo.wiki !== null)).toHaveLength(1);
  });

  it("answers 401 without a session and 403 to a non-member", async () => {
    expect((await appFor(null).request(`/api/orgs/${ORG}/repos`)).status).toBe(401);
    expect((await appFor(OTHER_USER).request(`/api/orgs/${ORG}/repos`)).status).toBe(403);
  });
});

describe("GET /api/orgs/:orgId/repos/:repoId/generation", () => {
  it("reports the run going now, the last finished one and the member's notice", async () => {
    const repoId = await insertRepo(db, {
      fullName: "acme/status",
      visibility: "public",
      orgs: [ORG],
    });
    const runId = await startRun(db, {
      orgId: ORG,
      repoId,
      trigger: "refresh",
      triggeredBy: USER,
      workflowId: `generate-wiki:${ORG}:${repoId}/${randomUUID()}`,
      status: "running",
      revisionId: null,
    });
    await notify(db, {
      orgId: ORG,
      userId: USER,
      type: "generation.failed",
      payload: {
        repoId,
        repoFullName: "acme/status",
        revisionId: null,
        outcome: "failed",
        failure: { kind: "user_fixable", reason: "quota_exceeded", message: "Quota used." },
      },
    });

    const res = await status(repoId);
    expect(res.status).toBe(200);
    const body: unknown = await res.json();
    expect(generationStatus.parse(body)).toEqual(body);
    expect(body).toMatchObject({
      running: { runId, trigger: "refresh", phase: "preparing" },
      lastFinished: null,
      lastNotice: { payload: { repoId, failure: { reason: "quota_exceeded" } } },
    });
  });

  it("answers 404 not_in_workspace for a repository outside the Workspace", async () => {
    const theirs = await insertRepo(db, {
      fullName: "acme/theirs",
      visibility: "public",
      orgs: [OTHER_ORG],
    });
    for (const repoId of [theirs, randomUUID(), "not-a-uuid"]) {
      const res = await status(repoId);
      expect(res.status, repoId).toBe(404);
      expect(apiError.parse(await res.json()).error).toBe("not_in_workspace");
    }
  });

  it("answers 401 without a session and 403 to a non-member", async () => {
    const repoId = randomUUID();
    expect((await status(repoId, null)).status).toBe(401);
    expect((await status(repoId, OTHER_USER)).status).toBe(403);
  });
});
