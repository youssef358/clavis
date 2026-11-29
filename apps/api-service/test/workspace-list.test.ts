import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import {
  workspaceRepoList,
  type GenerationNotificationPayload,
  type RunFailure,
  type WorkspaceRepo,
} from "@clavis/shared";
import { withOrgContext, type Db } from "../src/db/client.js";
import * as schema from "../src/db/schema.js";
import { notifications, repos, workspaceRepos } from "../src/db/schema.js";
import { finishRun, startRun } from "../src/generation/runs.js";
import { notify } from "../src/notifications/notify.js";
import { listWorkspaceRepos } from "../src/repos/list.js";
import { getGenerationStatus, listWorkspace } from "../src/repos/status.js";
import { loadWikiView } from "../src/wiki/serving.js";
import {
  claimRevision,
  getServingRevision,
  getServingRevisions,
  quarantinePublicRevisions,
  saveOutline,
  upsertPage,
} from "../src/wiki/store.js";
import type { Outline } from "../src/wiki/types.js";
import {
  TEST_URL,
  resetTestDb,
  seedOrganizations,
  seedUser,
  setupTestDb,
} from "./helpers/test-db.js";
import {
  WIKI_VERSION,
  insertRepo,
  planned,
  publishWiki,
  storedPage,
} from "./helpers/wiki-fixture.js";

/** The Workspace compared, repository by repository, with what each one reads on its own. */
const ORG = "org_list_a";
/** Another tenant with runs on ORG's repositories: none of them may show. */
const OTHER_ORG = "org_list_b";
/** Only the query-count test adds repositories here. */
const COUNT_ORG = "org_list_count";
const USER = "user_list";
/** Another member of ORG: their notices are theirs alone. */
const OTHER_USER = "user_list_other";

const NEXT_COMMIT = "c".repeat(40);

const OUTLINE: Outline = {
  pages: [
    planned("overview", "overview"),
    planned("architecture", "architecture"),
    planned("core", "topic"),
    planned("storage", "topic"),
  ],
};

const OUTLINE_FAILURE: RunFailure = {
  kind: "system",
  reason: "llm_platform",
  message: "Generation failed during the outline step.",
  step: "outline",
};

let db: Db;
let close: () => Promise<void>;

beforeAll(async () => {
  ({ db, close } = setupTestDb());
  await resetTestDb();
  await seedOrganizations([ORG, OTHER_ORG, COUNT_ORG]);
  await seedUser(USER, [ORG]);
  await seedUser(OTHER_USER, [ORG]);
});

afterAll(async () => {
  await close();
});

/** What a row of the list shows, in short: which wiki, which run, which notice. */
interface Shows {
  wiki: "public" | "org" | null;
  status: "active" | "broken";
  running: "preparing" | "pages" | "finishing" | null;
  lastFinished: "succeeded" | "failed" | "cache_hit" | null;
  notice: boolean;
}

const NOTHING: Shows = {
  wiki: null,
  status: "active",
  running: null,
  lastFinished: null,
  notice: false,
};

function showsOf(repo: WorkspaceRepo): Shows {
  return {
    wiki: repo.wiki?.scope ?? null,
    status: repo.status,
    running: repo.generation.running?.phase ?? null,
    lastFinished: repo.generation.lastFinished?.status ?? null,
    notice: repo.generation.lastNotice !== null,
  };
}

function workflowId(orgId: string, repoId: string): string {
  return `generate-wiki:${orgId}:${repoId}/${randomUUID()}`;
}

/** A running run, as preflight records one, for the given revision (or none yet). */
function running(orgId: string, repoId: string, revisionId: string | null): Promise<string> {
  return startRun(db, {
    orgId,
    repoId,
    trigger: "refresh",
    triggeredBy: USER,
    workflowId: workflowId(orgId, repoId),
    status: "running",
    revisionId,
  });
}

/** A run recorded and finished at once, as the finalize activities finish one. */
async function finished(
  orgId: string,
  repoId: string,
  status: "succeeded" | "failed",
  failure?: RunFailure,
): Promise<void> {
  const runId = await running(orgId, repoId, null);
  await finishRun(db, { orgId, runId, status, revisionId: null, failure });
}

/** A Generation writing its pages: the public revision claimed, the outline saved, two topics written. */
async function writing(orgId: string, repoId: string): Promise<void> {
  const claimant = workflowId(orgId, repoId);
  const claimed = await claimRevision(
    db,
    { repoId, orgId: null, commitSha: NEXT_COMMIT, generatorVersion: WIKI_VERSION },
    claimant,
    "platform",
  );
  if (claimed.kind !== "claimed") throw new Error(`claim answered ${claimed.kind}`);
  const ref = { revisionId: claimed.revisionId, orgId: null, claimant };
  await startRun(db, {
    orgId,
    repoId,
    trigger: "add",
    triggeredBy: USER,
    workflowId: claimant,
    status: "running",
    revisionId: claimed.revisionId,
  });
  await saveOutline(db, ref, OUTLINE);
  await upsertPage(db, ref, storedPage("core", 2));
  await upsertPage(db, ref, storedPage("storage", 3));
}

function refused(repoId: string): GenerationNotificationPayload {
  return {
    repoId,
    repoFullName: "list/refused",
    revisionId: null,
    outcome: "failed",
    failure: {
      kind: "user_fixable",
      reason: "quota_exceeded",
      message: "This organization used its quota.",
    },
  };
}

/** One state a Workspace entry can be in: how to make it, and what the list must show. */
interface State {
  name: string;
  visibility: "public" | "private";
  seed: (orgId: string, repoId: string) => Promise<void>;
  shows: Shows;
}

/** Every case of what getServingRevision serves, and every part of the Generation status. */
const STATES: State[] = [
  { name: "idle", visibility: "public", seed: () => Promise.resolve(), shows: NOTHING },
  {
    name: "public-wiki",
    visibility: "public",
    seed: async (_orgId, repoId) => {
      await publishWiki(db, { repoId, orgId: null });
    },
    shows: { ...NOTHING, wiki: "public" },
  },
  {
    name: "private-wiki",
    visibility: "private",
    seed: async (orgId, repoId) => {
      await publishWiki(db, { repoId, orgId });
    },
    shows: { ...NOTHING, wiki: "org" },
  },
  {
    // Generated while private, then public with no public revision yet.
    name: "public-fallback",
    visibility: "private",
    seed: async (orgId, repoId) => {
      await publishWiki(db, { repoId, orgId });
      await db.update(repos).set({ visibility: "public" }).where(eq(repos.id, repoId));
    },
    shows: { ...NOTHING, wiki: "org" },
  },
  {
    // Turned private, not quarantined yet: a private repository never serves the public revision.
    name: "turned-private",
    visibility: "public",
    seed: async (_orgId, repoId) => {
      await publishWiki(db, { repoId, orgId: null });
      await db.update(repos).set({ visibility: "private" }).where(eq(repos.id, repoId));
    },
    shows: NOTHING,
  },
  {
    name: "quarantined",
    visibility: "public",
    seed: async (_orgId, repoId) => {
      await publishWiki(db, { repoId, orgId: null });
      await quarantinePublicRevisions(db, repoId);
    },
    shows: NOTHING,
  },
  {
    name: "broken",
    visibility: "public",
    seed: async (orgId, repoId) => {
      await publishWiki(db, { repoId, orgId: null });
      await withOrgContext(db, orgId, (tx) =>
        tx
          .update(workspaceRepos)
          .set({ status: "broken" })
          .where(and(eq(workspaceRepos.orgId, orgId), eq(workspaceRepos.repoId, repoId))),
      );
    },
    shows: { ...NOTHING, wiki: "public", status: "broken" },
  },
  {
    name: "preparing",
    visibility: "public",
    seed: async (orgId, repoId) => {
      await running(orgId, repoId, null);
    },
    shows: { ...NOTHING, running: "preparing" },
  },
  {
    name: "writing",
    visibility: "public",
    seed: writing,
    shows: { ...NOTHING, running: "pages" },
  },
  {
    name: "failed",
    visibility: "public",
    seed: async (orgId, repoId) => {
      await finished(orgId, repoId, "succeeded");
      await finished(orgId, repoId, "failed", OUTLINE_FAILURE);
    },
    shows: { ...NOTHING, lastFinished: "failed" },
  },
  {
    name: "cache-hit",
    visibility: "public",
    seed: async (orgId, repoId) => {
      const revisionId = await publishWiki(db, { repoId, orgId: null });
      await startRun(db, {
        orgId,
        repoId,
        trigger: "refresh",
        triggeredBy: USER,
        workflowId: workflowId(orgId, repoId),
        status: "cache_hit",
        revisionId,
      });
    },
    shows: { ...NOTHING, wiki: "public", lastFinished: "cache_hit" },
  },
  {
    name: "noticed",
    visibility: "public",
    seed: async (orgId, repoId) => {
      await notify(db, {
        orgId,
        userId: USER,
        type: "generation.failed",
        payload: refused(repoId),
      });
    },
    shows: { ...NOTHING, notice: true },
  },
  {
    name: "everything",
    visibility: "public",
    seed: async (orgId, repoId) => {
      await publishWiki(db, { repoId, orgId: null });
      await finished(orgId, repoId, "failed", OUTLINE_FAILURE);
      await writing(orgId, repoId);
      await notify(db, {
        orgId,
        userId: USER,
        type: "generation.failed",
        payload: refused(repoId),
      });
    },
    shows: {
      wiki: "public",
      status: "active",
      running: "pages",
      lastFinished: "failed",
      notice: true,
    },
  },
];

/** Adds one repository per state to the Workspace; returns their full names. */
async function seedStates(orgId: string, prefix: string): Promise<string[]> {
  const names: string[] = [];
  for (const state of STATES) {
    const fullName = `list/${prefix}-${state.name}`;
    const repoId = await insertRepo(db, { fullName, visibility: state.visibility, orgs: [orgId] });
    await state.seed(orgId, repoId);
    names.push(fullName);
  }
  return names;
}

/** A connection to the test database that counts every statement drizzle sends. */
function countingDb(): { db: Db; queries: () => number; close: () => Promise<void> } {
  let sent = 0;
  const client = postgres(TEST_URL, { max: 10 });
  const counted = drizzle(client, {
    schema,
    logger: {
      logQuery: () => {
        sent += 1;
      },
    },
  });
  return { db: counted, queries: () => sent, close: () => client.end({ timeout: 5 }) };
}

describe("listWorkspace over many repositories", () => {
  /** ORG's repositories by full name, one per state, and one with a malformed notice. */
  let names: string[];
  let repoIds: string[];

  beforeAll(async () => {
    names = await seedStates(ORG, "a");
    // A notice the shared contract refuses, newer than a valid one: the valid one shows.
    const malformed = await insertRepo(db, {
      fullName: "list/a-malformed-notice",
      visibility: "public",
      orgs: [ORG],
    });
    await notify(db, {
      orgId: ORG,
      userId: USER,
      type: "generation.failed",
      payload: refused(malformed),
    });
    await withOrgContext(db, ORG, (tx) =>
      tx.insert(notifications).values({
        orgId: ORG,
        userId: USER,
        type: "generation.started",
        payload: refused(malformed),
      }),
    );
    names.push("list/a-malformed-notice");
    repoIds = (await listWorkspaceRepos(db, ORG)).map((entry) => entry.repoId);

    // What the list must leave out: another Organization's runs and another member's notices.
    for (const repoId of repoIds) {
      await running(OTHER_ORG, repoId, null);
      await finished(OTHER_ORG, repoId, "failed", OUTLINE_FAILURE);
      await notify(db, {
        orgId: ORG,
        userId: OTHER_USER,
        type: "generation.failed",
        payload: refused(repoId),
      });
    }
  });

  it("lists each repository exactly as it reads on its own, byte for byte", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const list = await listWorkspace(db, ORG, USER);

      expect(workspaceRepoList.parse({ repos: list })).toEqual({ repos: list });
      expect(list.map((repo) => repo.fullName)).toEqual([...names].sort());
      const shown = new Map(list.map((repo) => [repo.fullName, showsOf(repo)]));
      for (const state of STATES) {
        expect(shown.get(`list/a-${state.name}`), state.name).toEqual(state.shows);
      }
      expect(shown.get("list/a-malformed-notice")).toEqual({ ...NOTHING, notice: true });

      // Each repository read on its own: its entry, the wiki route's summary and the
      // status route's body, put together as the response always was.
      const entries = new Map(
        (await listWorkspaceRepos(db, ORG)).map((entry) => [entry.repoId, entry]),
      );
      const oneByOne = [];
      for (const { repoId } of list) {
        oneByOne.push({
          ...entries.get(repoId),
          wiki: (await loadWikiView(db, { orgId: ORG, repoId }))?.revision ?? null,
          generation: await getGenerationStatus(db, { orgId: ORG, repoId, userId: USER }),
        });
      }
      expect(JSON.stringify(list)).toBe(JSON.stringify(oneByOne));
    } finally {
      warn.mockRestore();
    }
  });

  it("serves each repository what getServingRevision serves it, to members and anonymously", async () => {
    for (const orgId of [ORG, OTHER_ORG, null]) {
      const served = await getServingRevisions(db, { orgId, repoIds });
      for (const repoId of repoIds) {
        expect(served.get(repoId) ?? null).toEqual(await getServingRevision(db, { orgId, repoId }));
      }
    }
    // Not vacuous: ORG is served public and private wikis, an anonymous reader public ones only.
    const member = [...(await getServingRevisions(db, { orgId: ORG, repoIds })).values()];
    expect(new Set(member.map((ref) => ref.orgId))).toEqual(new Set([null, ORG]));
    const anonymous = [...(await getServingRevisions(db, { orgId: null, repoIds })).values()];
    expect(anonymous.length).toBeGreaterThan(0);
    expect(anonymous.every((ref) => ref.orgId === null)).toBe(true);
  });

  it("reads a Workspace in the same number of queries whatever its size", async () => {
    const counting = countingDb();
    try {
      await seedStates(COUNT_ORG, "first");
      expect(await listWorkspace(counting.db, COUNT_ORG, USER)).toHaveLength(STATES.length);
      const few = counting.queries();

      for (const prefix of ["second", "third", "fourth"]) await seedStates(COUNT_ORG, prefix);
      expect(await listWorkspace(counting.db, COUNT_ORG, USER)).toHaveLength(4 * STATES.length);
      const many = counting.queries() - few;

      expect(many).toBe(few);
    } finally {
      await counting.close();
    }
  });
});
