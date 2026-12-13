import { repoAdded, workspaceRepoList } from "@clavis/shared";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { withOrgContext, type Db } from "../src/db/client.js";
import { repos, workspaceRepos } from "../src/db/schema.js";
import type { MemberGenerationInput } from "../src/generation/job.js";
import type { GithubClient, GithubRepoMetadata } from "../src/github/client.js";
import { recordInstallation } from "../src/github/installations.js";
import { createApp } from "../src/http/app.js";
import type { GenerationStarter } from "../src/temporal/client.js";
import { generationWorkflowId } from "../src/temporal/ids.js";
import { resetTestDb, seedOrganizations, seedUser, setupTestDb } from "./helpers/test-db.js";
import { quarantinePublicRevisions } from "../src/wiki/store.js";
import { publishWiki } from "./helpers/wiki-fixture.js";

const ORG = "org_ask_adds";
const USER = "user_ask_adds";
/** ORG's installation: it was granted acme/turned-private. */
const INSTALLATION = "inst-ask-adds";

let db: Db;
let close: () => Promise<void>;

function meta(
  githubId: string,
  fullName: string,
  visibility: "public" | "private",
  sizeKb = 500,
): GithubRepoMetadata {
  return {
    githubId,
    fullName,
    visibility,
    defaultBranch: "main",
    sizeKb,
    cloneUrl: `https://github.com/${fullName}.git`,
    description: visibility === "public" ? "Widgets for everyone." : "Internal widgets.",
    language: "TypeScript",
    stars: 12,
  };
}

/** Every repository on this fake GitHub. */
const WORLD = [
  meta("3001", "acme/served", "public"),
  meta("3002", "acme/unserved", "public"),
  meta("3003", "acme/unknown", "public"),
  // Public when Clavis last looked (its row says so, and its public wiki is served), private now.
  meta("3004", "acme/turned-private", "private"),
  meta("3005", "acme/huge", "public", 9_000_000),
  meta("3006", "acme/quarantined", "public"),
];

const find = (fullName: string) => WORLD.find((repo) => repo.fullName === fullName) ?? null;

/** GitHub as the member's token sees it (public only) and as ORG's installation does. */
const fakeGithub: GithubClient = {
  getRepo: (_reader, owner, repo) => {
    const found = find(`${owner}/${repo}`);
    return Promise.resolve(found?.visibility === "public" ? found : null);
  },
  getRepoAsInstallation: (installationId, owner, repo) => {
    const found = find(`${owner}/${repo}`);
    const sees =
      installationId === INSTALLATION &&
      found !== null &&
      (found.visibility === "public" || found.fullName === "acme/turned-private");
    return Promise.resolve(sees ? found : null);
  },
  getUserByLogin: () => Promise.resolve(null),
  getInstallationAccount: () => Promise.resolve({ login: "acme" }),
  mintInstallationToken: () => Promise.resolve("ghs_faketoken"),
};

/** Every Generation the API asked to start. */
const starts: MemberGenerationInput[] = [];
const fakeStarter: GenerationStarter = {
  start: (input) => {
    starts.push(input);
    return Promise.resolve({
      workflowId: generationWorkflowId(input.orgId, input.repoId),
      started: true,
    });
  },
};

function app() {
  return createApp({
    auth: null,
    db,
    github: {
      client: fakeGithub,
      slug: "clavis-test",
      maxRepoSizeKb: 2_000_000,
      platformInstallationId: null,
      userToken: () => Promise.resolve(null),
    },
    generation: fakeStarter,
    getSession: () => Promise.resolve({ user: { id: USER } }),
  });
}

async function add(body: Record<string, unknown>) {
  const res = await app().request(`/api/orgs/${ORG}/repos`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function workspace() {
  const res = await app().request(`/api/orgs/${ORG}/repos`);
  return workspaceRepoList.parse(await res.json()).repos;
}

/** A row as an earlier add left it, under GitHub's id; with `wiki`, its public wiki published. */
async function known(githubId: string, fullName: string, wiki: boolean): Promise<string> {
  const [row] = await db
    .insert(repos)
    .values({ githubId, fullName, visibility: "public", defaultBranch: "main" })
    .returning({ id: repos.id });
  if (wiki) await publishWiki(db, { repoId: row!.id, orgId: null });
  return row!.id;
}

let served: string;

beforeAll(async () => {
  ({ db, close } = setupTestDb());
  await resetTestDb();
  await seedOrganizations([ORG]);
  await seedUser(USER, [ORG]);
  await recordInstallation(db, { orgId: ORG, installationId: INSTALLATION, accountLogin: "acme" });
  served = await known("3001", "acme/served", true);
  await known("3002", "acme/unserved", false);
  await known("3004", "acme/old-name", true);
  await known("3005", "acme/huge", true);
  await quarantinePublicRevisions(db, await known("3006", "acme/quarantined", true));
});

afterAll(async () => {
  await close();
});

beforeEach(() => {
  starts.length = 0;
});

describe("POST /api/orgs/:orgId/repos with generate: false", () => {
  it("adds a public repository whose public wiki is served, and starts no Generation", async () => {
    const { status, body } = await add({ ref: "acme/served", generate: false });
    expect(status).toBe(201);
    expect(repoAdded.parse(body)).toMatchObject({
      repoId: served,
      fullName: "acme/served",
      generation: null,
    });
    expect(starts).toEqual([]);
    const [entry] = (await workspace()).filter((repo) => repo.repoId === served);
    // The member reads the public wiki at once; no run of the Organization's exists.
    expect(entry?.wiki).toMatchObject({ scope: "public" });
    expect(entry?.generation).toEqual({ running: null, lastFinished: null, lastNotice: null });
    // GitHub's words are recorded, as at any add.
    const [row] = await db.select().from(repos).where(eq(repos.id, served));
    expect(row?.description).toBe("Widgets for everyone.");
  });

  it("leaves an entry already in the Workspace as it is, a broken one included", async () => {
    await withOrgContext(db, ORG, (tx) =>
      tx
        .update(workspaceRepos)
        .set({ status: "broken" })
        .where(and(eq(workspaceRepos.orgId, ORG), eq(workspaceRepos.repoId, served))),
    );
    const { status } = await add({ ref: "acme/served", generate: false });
    expect(status).toBe(200);
    expect(starts).toEqual([]);
    const [entry] = (await workspace()).filter((repo) => repo.repoId === served);
    expect(entry?.status).toBe("broken");
  });

  it("refuses a repository GitHub now calls private, though its public wiki is still served", async () => {
    const { status, body } = await add({ ref: "acme/turned-private", generate: false });
    expect(status).toBe(409);
    expect(body).toMatchObject({
      error: "no_public_wiki",
      message:
        "Clavis serves no public wiki of this repository now. Add it from your Workspace to generate its wiki.",
    });
    expect((await workspace()).map((repo) => repo.fullName)).not.toContain("acme/turned-private");
    // A refusal writes nothing: the row keeps the name and description it had.
    const [row] = await db.select().from(repos).where(eq(repos.githubId, "3004"));
    expect(row?.fullName).toBe("acme/old-name");
    expect(row?.description).toBeNull();
  });

  it("refuses a public repository with no served public wiki, and writes no row for an unknown one", async () => {
    expect((await add({ ref: "acme/unserved", generate: false })).status).toBe(409);
    expect((await add({ ref: "acme/unknown", generate: false })).status).toBe(409);
    expect(await db.select().from(repos).where(eq(repos.githubId, "3003"))).toEqual([]);
    expect((await workspace()).map((repo) => repo.fullName)).toEqual(["acme/served"]);
    expect(starts).toEqual([]);
  });

  it("refuses a public repository whose public revision is quarantined", async () => {
    const { status, body } = await add({ ref: "acme/quarantined", generate: false });
    expect(status).toBe(409);
    expect(body).toMatchObject({ error: "no_public_wiki" });
  });

  it("keeps the add's usual refusals", async () => {
    expect((await add({ ref: "https://gitlab.com/a/b", generate: false })).status).toBe(400);
    expect((await add({ ref: "acme/huge", generate: false })).status).toBe(413);
    expect((await add({ ref: "acme/nowhere", generate: false })).status).toBe(404);
    expect(starts).toEqual([]);
  });

  it("refuses a generate that is neither true nor false", async () => {
    const { status, body } = await add({ ref: "acme/served", generate: "no" });
    expect(status).toBe(400);
    expect(body).toMatchObject({ error: "invalid_generate" });
  });

  it("still generates when generate is true or left out", async () => {
    expect((await add({ ref: "acme/unserved", generate: true })).status).toBe(201);
    expect(starts).toHaveLength(1);
    expect((await add({ ref: "acme/unknown" })).status).toBe(201);
    expect(starts).toHaveLength(2);
  });
});
