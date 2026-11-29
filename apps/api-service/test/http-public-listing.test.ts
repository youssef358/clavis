import { apiError, publicWikiList } from "@clavis/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { SessionUser } from "../src/auth/org-context.js";
import type { Db } from "../src/db/client.js";
import { repos } from "../src/db/schema.js";
import { createApp } from "../src/http/app.js";
import { resetTestDb, seedOrganizations, setupTestDb } from "./helpers/test-db.js";
import { insertRepo, publishWiki } from "./helpers/wiki-fixture.js";

const ORG = "org_public_listing";

let db: Db;
let close: () => Promise<void>;

/** The session the app would read: the listing must never ask for one. */
const getSession = vi.fn<(headers: Headers) => Promise<SessionUser | null>>(() =>
  Promise.resolve(null),
);

async function get(path: string) {
  const res = await createApp({ auth: null, db, getSession }).request(path);
  return { res, body: (await res.json()) as unknown };
}

beforeAll(async () => {
  ({ db, close } = setupTestDb());
  await resetTestDb();
  await seedOrganizations([ORG]);
  for (const [fullName, description] of [
    ["pallets/flask", "The Python micro framework for building web applications."],
    ["expressjs/express", "Fast, unopinionated, minimalist web framework for node."],
    ["psf/requests", "A simple, yet elegant, HTTP library."],
  ] as const) {
    const repoId = await insertRepo(db, { fullName, visibility: "public", orgs: [ORG] });
    await db.update(repos).set({ description }).where(eq(repos.id, repoId));
    await publishWiki(db, { repoId, orgId: null });
  }
});

afterAll(async () => {
  await close();
});

describe("GET /api/public/wikis", () => {
  it("lists the public wikis without a session, and may be kept a minute by any cache", async () => {
    const { res, body } = await get("/api/public/wikis");

    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=60");
    const list = publicWikiList.parse(body);
    expect(list.wikis.map((wiki) => wiki.fullName).sort()).toEqual([
      "expressjs/express",
      "pallets/flask",
      "psf/requests",
    ]);
    expect(list).toMatchObject({ total: 3, nextCursor: null });
    expect(getSession).not.toHaveBeenCalled();
  });

  it("searches the names and descriptions", async () => {
    const { body } = await get("/api/public/wikis?q=web%20FRAMEWORK");

    expect(
      publicWikiList
        .parse(body)
        .wikis.map((wiki) => wiki.fullName)
        .sort(),
    ).toEqual(["expressjs/express", "pallets/flask"]);
  });

  it("pages with limit and cursor", async () => {
    const first = publicWikiList.parse((await get("/api/public/wikis?limit=2")).body);
    const cursor = encodeURIComponent(first.nextCursor!);
    const rest = publicWikiList.parse(
      (await get(`/api/public/wikis?limit=2&cursor=${cursor}`)).body,
    );

    expect(first.wikis).toHaveLength(2);
    expect(rest).toMatchObject({ total: 3, nextCursor: null });
    expect([...first.wikis, ...rest.wikis].map((wiki) => wiki.fullName).sort()).toEqual([
      "expressjs/express",
      "pallets/flask",
      "psf/requests",
    ]);
  });

  it("answers 400 invalid_query for a bad limit, a long or NUL search, or a forged cursor", async () => {
    const forged = Buffer.from(
      "2026-02-31T00:00:00.000000Z|8a1f0c52-5d0e-4a8e-9a4c-2f1f8f7f6b11",
      "utf8",
    ).toString("base64url");
    const yearZero = Buffer.from(
      "0000-01-01T00:00:00.000000Z|00000000-0000-0000-0000-000000000000",
      "utf8",
    ).toString("base64url");
    for (const query of [
      "limit=0",
      "limit=31",
      "limit=ten",
      `q=${"a".repeat(101)}`,
      "q=a%00b",
      `cursor=${forged}`,
      `cursor=${yearZero}`,
      "cursor=",
    ]) {
      const { res, body } = await get(`/api/public/wikis?${query}`);
      expect(res.status, query).toBe(400);
      expect(apiError.parse(body).error).toBe("invalid_query");
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
    expect((await get(`/api/public/wikis?q=${"a".repeat(100)}`)).res.status).toBe(200);
  });
});
