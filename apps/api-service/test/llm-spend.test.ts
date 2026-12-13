import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PlatformPrice } from "../src/config.js";
import { createDb, type Db } from "../src/db/client.js";
import {
  SPEND_WINDOW_MS,
  costMicros,
  orgPrivateWikiSpentMicros,
  orgQuestionSpentMicros,
  publicWikiSpentMicros,
} from "../src/llm/spend.js";
import { resetTestDb, seedOrganizations, setupTestDb } from "./helpers/test-db.js";

const ORG_A = "org_spend_a";
const ORG_B = "org_spend_b";
/** Owns the private revision the public sum leaves out, so no other sum sees it. */
const ORG_C = "org_spend_c";
const PRICE: PlatformPrice = { inputUsdPerMtok: 0.22, outputUsdPerMtok: 0.88 };

type Usage = { inputTokens: number; outputTokens: number } | Record<string, never> | null;

let db: Db;
let close: () => Promise<void>;
/** The migrations owner, past RLS, to write rows at any time and with any payer. */
let owner: Db;
let closeOwner: () => Promise<void>;

beforeAll(async () => {
  ({ db, close } = setupTestDb());
  ({ db: owner, close: closeOwner } = createDb(process.env.DATABASE_URL_TEST_MIGRATIONS!));
  await resetTestDb();
  await seedOrganizations([ORG_A, ORG_B, ORG_C]);
});

afterAll(async () => {
  await closeOwner();
  await close();
});

/** A new repository, public or private: each test's rows are its own. */
async function newRepo(visibility: "public" | "private"): Promise<string> {
  const name = randomUUID();
  const [row] = await owner.execute<{ id: string }>(sql`
    INSERT INTO repos (github_id, full_name, visibility, default_branch)
    VALUES (${name}, ${`spend/${name}`}, ${visibility}, 'main')
    RETURNING id
  `);
  return row!.id;
}

/** A revision created `hoursAgo` hours before the database's now, with its usage so far. */
async function revision(row: {
  repoId: string;
  orgId: string | null;
  keySource: "platform" | "org" | null;
  usage: Usage;
  hoursAgo?: number;
  status?: "generating" | "published" | "failed" | "quarantined";
  /** Paid from the scheduler's cap rather than the members'; public revisions only. */
  scheduleBudget?: boolean;
}): Promise<string> {
  const [inserted] = await owner.execute<{ id: string }>(sql`
    INSERT INTO wiki_revisions
      (repo_id, org_id, commit_sha, generator_version, status, key_source, token_usage, created_at,
        schedule_budget)
    VALUES (
      ${row.repoId}, ${row.orgId}, ${randomUUID().replaceAll("-", "").padEnd(40, "0")}, 'spend',
      ${row.status ?? "published"}, ${row.keySource},
      ${row.usage === null ? null : JSON.stringify(row.usage)}::jsonb,
      now() - make_interval(hours => ${row.hoursAgo ?? 1}), ${row.scheduleBudget ?? false}
    )
    RETURNING id
  `);
  return inserted!.id;
}

/** A Chat Session of `orgId` pinned to `revisionId`. */
async function session(orgId: string, repoId: string, revisionId: string): Promise<string> {
  const [row] = await owner.execute<{ id: string }>(sql`
    INSERT INTO chat_sessions (org_id, repo_id, revision_id, user_id)
    VALUES (${orgId}, ${repoId}, ${revisionId}, 'user_spend')
    RETURNING id
  `);
  return row!.id;
}

/** A message stored `hoursAgo` hours before the database's now. */
async function message(row: {
  sessionId: string;
  orgId: string;
  role: "user" | "assistant";
  keySource: "platform" | "org" | null;
  usage: Usage;
  hoursAgo?: number;
}): Promise<void> {
  await owner.execute(sql`
    INSERT INTO chat_messages (session_id, org_id, role, parts, token_usage, key_source, created_at)
    VALUES (
      ${row.sessionId}, ${row.orgId}, ${row.role}, '[]'::jsonb,
      ${row.usage === null ? null : JSON.stringify(row.usage)}::jsonb, ${row.keySource},
      now() - make_interval(hours => ${row.hoursAgo ?? 1})
    )
  `);
}

const usage = (inputTokens: number, outputTokens: number) => ({ inputTokens, outputTokens });

describe("costMicros", () => {
  it("prices tokens at dollars per million tokens, in whole micro-dollars rounded up", () => {
    expect(costMicros(usage(1_000_000, 0), PRICE)).toBe(220_000);
    expect(costMicros(usage(0, 1_000_000), PRICE)).toBe(880_000);
    // 33,884.84 + 1,345.52: a measured answer of 154,022 tokens in and 1,529 out.
    expect(costMicros(usage(154_022, 1_529), PRICE)).toBe(35_231);
    expect(costMicros(usage(0, 0), PRICE)).toBe(0);
  });

  it("never rounds a whole amount up by a floating-point error", () => {
    // 100 × 1.1 is 110.00000000000001 in floating point; 7 × 0.07 is 0.49000000000000005.
    expect(costMicros(usage(100, 0), { inputUsdPerMtok: 1.1, outputUsdPerMtok: 0 })).toBe(110);
    expect(costMicros(usage(0, 700), { inputUsdPerMtok: 0, outputUsdPerMtok: 0.07 })).toBe(49);
    expect(costMicros(usage(1, 0), { inputUsdPerMtok: 0.072, outputUsdPerMtok: 0 })).toBe(1);
  });

  it("rounds a price with more decimals than it holds up, never down", () => {
    // $0.2200004 per million tokens is 220,000.4 micro-dollars per million: a million tokens
    // cost 220,001 once rounded up, where a price rounded to nearest would say 220,000.
    const sevenDecimals = { inputUsdPerMtok: 0.2200004, outputUsdPerMtok: 0 };
    expect(costMicros(usage(1_000_000, 0), sevenDecimals)).toBe(220_001);
    // A price below the smallest step still costs something.
    expect(costMicros(usage(1_000_000, 0), { inputUsdPerMtok: 1e-7, outputUsdPerMtok: 0 })).toBe(1);
  });

  it("is exact for a day's tokens at an expensive model's price", () => {
    const price = { inputUsdPerMtok: 75, outputUsdPerMtok: 150 };
    expect(costMicros(usage(900_000_000, 100_000_000), price)).toBe(82_500_000_000);
  });
});

describe("publicWikiSpentMicros", () => {
  it("prices the public revisions created in the last 24 hours, whatever their status", async () => {
    // The public sum covers every public revision on the Platform, so other tests' rows are in
    // it too: this test reads what its own rows add. Each amount it adds is a whole number of
    // micro-dollars, so the sum rounded up grows by exactly that amount.
    const then = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const before = await publicWikiSpentMicros(db, PRICE, "members");
    const beforeThen = await publicWikiSpentMicros(db, PRICE, "members", then);
    const repoId = await newRepo("public");
    for (const status of ["generating", "published", "failed", "quarantined"] as const) {
      await revision({
        repoId,
        orgId: null,
        keySource: "platform",
        usage: usage(250_000, 10_000),
        status,
      });
    }
    // Left out: created 25 hours back, private, and not one token recorded yet.
    await revision({
      repoId,
      orgId: null,
      keySource: "platform",
      usage: usage(9_000_000, 0),
      hoursAgo: 25,
    });
    await revision({ repoId, orgId: ORG_C, keySource: "platform", usage: usage(7_000_000, 0) });
    await revision({ repoId, orgId: null, keySource: "platform", usage: null });
    await revision({ repoId, orgId: null, keySource: "platform", usage: {} });

    // The window's tokens are summed, then priced once.
    const spent = costMicros(usage(1_000_000, 40_000), PRICE);
    expect(spent).toBe(255_200);
    expect((await publicWikiSpentMicros(db, PRICE, "members")) - before).toBe(spent);

    // The window is the 24 hours before `now`: two hours ago, the 25-hour-old revision was
    // 23 hours old. Only that lower bound applies, as the database's clock writes created_at.
    expect(SPEND_WINDOW_MS).toBe(24 * 60 * 60 * 1000);
    const spentThen = costMicros(usage(10_000_000, 40_000), PRICE);
    expect(spentThen).toBe(2_235_200);
    expect((await publicWikiSpentMicros(db, PRICE, "members", then)) - beforeThen).toBe(spentThen);
  });

  it("sums the scheduler's public revisions apart from the members'", async () => {
    const membersBefore = await publicWikiSpentMicros(db, PRICE, "members");
    const scheduleBefore = await publicWikiSpentMicros(db, PRICE, "schedule");
    const repoId = await newRepo("public");
    await revision({
      repoId,
      orgId: null,
      keySource: "platform",
      usage: usage(1_000_000, 0),
      scheduleBudget: true,
    });
    await revision({ repoId, orgId: null, keySource: "platform", usage: usage(0, 1_000_000) });
    // A private revision is in neither.
    await revision({ repoId, orgId: ORG_C, keySource: "platform", usage: usage(5_000_000, 0) });

    expect((await publicWikiSpentMicros(db, PRICE, "schedule")) - scheduleBefore).toBe(
      costMicros(usage(1_000_000, 0), PRICE),
    );
    expect((await publicWikiSpentMicros(db, PRICE, "members")) - membersBefore).toBe(
      costMicros(usage(0, 1_000_000), PRICE),
    );
  });
});

describe("orgPrivateWikiSpentMicros", () => {
  it("prices the Organization's revisions on Clavis's key created in the last 24 hours", async () => {
    const privateRepo = await newRepo("private");
    const publicRepo = await newRepo("public");
    await revision({
      repoId: privateRepo,
      orgId: ORG_A,
      keySource: "platform",
      usage: usage(300_000, 20_000),
      status: "generating",
    });
    await revision({
      repoId: privateRepo,
      orgId: ORG_A,
      keySource: "platform",
      usage: usage(200_000, 5_000),
      status: "failed",
    });
    await revision({ repoId: privateRepo, orgId: ORG_A, keySource: "platform", usage: null });
    // Left out: on its own key, a public revision, 25 hours back, and another Organization's.
    await revision({
      repoId: privateRepo,
      orgId: ORG_A,
      keySource: "org",
      usage: usage(5_000_000, 0),
    });
    await revision({
      repoId: publicRepo,
      orgId: null,
      keySource: "platform",
      usage: usage(5_000_000, 0),
    });
    await revision({
      repoId: privateRepo,
      orgId: ORG_A,
      keySource: "platform",
      usage: usage(5_000_000, 0),
      hoursAgo: 25,
    });
    await revision({
      repoId: privateRepo,
      orgId: ORG_B,
      keySource: "platform",
      usage: usage(5_000_000, 0),
    });

    expect(await orgPrivateWikiSpentMicros(db, ORG_A, PRICE)).toBe(
      costMicros(usage(500_000, 25_000), PRICE),
    );
    expect(await orgPrivateWikiSpentMicros(db, ORG_B, PRICE)).toBe(
      costMicros(usage(5_000_000, 0), PRICE),
    );
  });
});

describe("orgQuestionSpentMicros", () => {
  it("prices the Organization's answers on Clavis's key of the last 24 hours, public and private", async () => {
    const publicRepo = await newRepo("public");
    const privateRepo = await newRepo("private");
    const onPublic = await session(
      ORG_A,
      publicRepo,
      await revision({ repoId: publicRepo, orgId: null, keySource: "platform", usage: null }),
    );
    const onPrivate = await session(
      ORG_A,
      privateRepo,
      await revision({ repoId: privateRepo, orgId: ORG_A, keySource: "platform", usage: null }),
    );
    const theirs = await session(
      ORG_B,
      publicRepo,
      await revision({ repoId: publicRepo, orgId: null, keySource: "platform", usage: null }),
    );
    const answer = { orgId: ORG_A, role: "assistant", keySource: "platform" } as const;
    await message({ ...answer, sessionId: onPublic, usage: usage(150_000, 1_500) });
    await message({ ...answer, sessionId: onPrivate, usage: usage(50_000, 500) });
    await message({ ...answer, sessionId: onPrivate, usage: null });
    // Left out: a question, an answer on its own key, one 25 hours back, another Organization's.
    await message({ ...answer, sessionId: onPrivate, role: "user", usage: usage(1_000_000, 0) });
    await message({
      ...answer,
      sessionId: onPrivate,
      keySource: "org",
      usage: usage(1_000_000, 0),
    });
    await message({ ...answer, sessionId: onPublic, usage: usage(1_000_000, 0), hoursAgo: 25 });
    await message({ ...answer, orgId: ORG_B, sessionId: theirs, usage: usage(1_000_000, 0) });

    expect(await orgQuestionSpentMicros(db, ORG_A, PRICE)).toBe(
      costMicros(usage(200_000, 2_000), PRICE),
    );
    expect(await orgQuestionSpentMicros(db, ORG_B, PRICE)).toBe(
      costMicros(usage(1_000_000, 0), PRICE),
    );
  });
});
