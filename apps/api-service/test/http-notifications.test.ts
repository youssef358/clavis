import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { apiError, notificationList, type GenerationNotificationPayload } from "@clavis/shared";
import { createDb, type Db } from "../src/db/client.js";
import { createApp } from "../src/http/app.js";
import { notify } from "../src/notifications/notify.js";
import { resetTestDb, seedOrganizations, seedUser, setupTestDb } from "./helpers/test-db.js";

const ORG = "org_http_inbox";
/** USER is not a member here. */
const STRANGER_ORG = "org_http_inbox_stranger";
const USER = "user_http_inbox";
const OTHER_USER = "user_http_inbox_other";

const published: GenerationNotificationPayload = {
  repoId: "8a1f0c52-5d0e-4a8e-9a4c-2f1f8f7f6b11",
  repoFullName: "acme/widgets",
  revisionId: "0b7c6a8e-1a2b-4c3d-8e9f-0a1b2c3d4e5f",
  outcome: "published",
  failure: null,
};

/** Every write is typed JSON, as the web-app's client sends it (the CSRF check). */
const JSON_WRITE = { method: "POST", headers: { "content-type": "application/json" } };

let db: Db;
let close: () => Promise<void>;
let owner: Db;
let closeOwner: () => Promise<void>;

function appFor(userId: string | null) {
  return createApp({
    auth: null,
    db,
    getSession: () => Promise.resolve(userId ? { user: { id: userId } } : null),
  });
}

function get(query = "", userId: string | null = USER, orgId = ORG) {
  return appFor(userId).request(`/api/orgs/${orgId}/notifications${query}`);
}

/** Writes `count` notifications for `userId` through notify(), the worker's writer. */
async function notifyTimes(count: number, userId = USER): Promise<void> {
  for (let i = 0; i < count; i++) {
    await notify(db, { orgId: ORG, userId, type: "generation.succeeded", payload: published });
  }
}

/** The ids of USER's notifications, newest first, through the route. */
async function listedIds(query = ""): Promise<string[]> {
  const res = await get(query);
  return notificationList.parse(await res.json()).notifications.map((n) => n.id);
}

async function expectError(res: Response, status: number, error: string) {
  expect(res.status).toBe(status);
  expect(apiError.parse(await res.json()).error).toBe(error);
}

beforeAll(async () => {
  ({ db, close } = setupTestDb());
  ({ db: owner, close: closeOwner } = createDb(process.env.DATABASE_URL_TEST_MIGRATIONS!));
  await resetTestDb();
  await seedOrganizations([ORG, STRANGER_ORG]);
  await seedUser(USER, [ORG]);
  await seedUser(OTHER_USER, [ORG]);
});

afterAll(async () => {
  await closeOwner();
  await close();
});

beforeEach(async () => {
  await owner.execute(sql`TRUNCATE notifications`);
});

describe("GET /api/orgs/:orgId/notifications", () => {
  it("401s without a session and 403s outside the member's organizations", async () => {
    expect((await get("", null)).status).toBe(401);
    expect((await get("", USER, STRANGER_ORG)).status).toBe(403);
  });

  it("lists the member's notifications as the shared contract reads them", async () => {
    await notifyTimes(2);
    await notifyTimes(1, OTHER_USER);

    const res = await get();
    expect(res.status).toBe(200);
    const body = notificationList.parse(await res.json());
    expect(body.notifications).toHaveLength(2);
    expect(body.notifications[0]).toMatchObject({ type: "generation.succeeded", readAt: null });
    expect(body).toMatchObject({ unreadCount: 2, nextCursor: null });
  });

  it("pages with limit and before, and filters with unread", async () => {
    await notifyTimes(3);
    const all = await listedIds();
    expect(all).toHaveLength(3);

    const first = notificationList.parse(await (await get("?limit=2")).json());
    expect(first.notifications.map((n) => n.id)).toEqual(all.slice(0, 2));
    expect(first.nextCursor).not.toBeNull();
    expect(await listedIds(`?limit=2&before=${first.nextCursor}`)).toEqual(all.slice(2));

    const read = await appFor(USER).request(
      `/api/orgs/${ORG}/notifications/${all[0]}/read`,
      JSON_WRITE,
    );
    expect(read.status).toBe(204);
    expect(await listedIds("?unread=1")).toEqual(all.slice(1));
    expect(await listedIds("?unread=0")).toEqual(all);
  });

  it("answers 400 invalid_query for a bad parameter", async () => {
    for (const query of [
      "?unread=yes",
      "?unread=",
      "?limit=0",
      "?limit=51",
      "?limit=2.5",
      "?limit=-1",
      "?limit=ten",
      "?limit=1e1",
      "?limit=0x10",
      "?limit=",
      "?before=",
      "?before=not-a-cursor",
    ]) {
      const res = await get(query);
      expect(res.status, query).toBe(400);
      expect(apiError.parse(await res.json()), query).toMatchObject({
        error: "invalid_query",
        message: expect.stringContaining("limit") as unknown,
      });
    }
    expect((await get("?limit=50&cachebust=1")).status).toBe(200);
  });
});

describe("POST /api/orgs/:orgId/notifications/:id/read", () => {
  it("marks the member's notification read with 204, again and again", async () => {
    await notifyTimes(1);
    const [id] = await listedIds();
    const url = `/api/orgs/${ORG}/notifications/${id}/read`;

    for (let i = 0; i < 2; i++) {
      const res = await appFor(USER).request(url, JSON_WRITE);
      expect(res.status).toBe(204);
      expect(await res.text()).toBe("");
    }
    const body = notificationList.parse(await (await get()).json());
    expect(body.unreadCount).toBe(0);
    expect(body.notifications[0]?.readAt).not.toBeNull();
  });

  it("404s no_notification for another member's notification, an unknown id or a non-uuid", async () => {
    await notifyTimes(1, OTHER_USER);
    const [theirs] = await owner.execute<{ id: string }>(sql`SELECT id FROM notifications`);

    for (const id of [theirs!.id, "00000000-0000-4000-8000-000000000000", "not-a-uuid"]) {
      const url = `/api/orgs/${ORG}/notifications/${id}/read`;
      await expectError(await appFor(USER).request(url, JSON_WRITE), 404, "no_notification");
    }
    const unread = await owner.execute(sql`SELECT id FROM notifications WHERE read_at IS NULL`);
    expect(unread).toHaveLength(1);
  });

  it("is a write the CSRF check guards: a bodyless form-type post is refused", async () => {
    await notifyTimes(1);
    const [id] = await listedIds();

    const res = await appFor(USER).request(`/api/orgs/${ORG}/notifications/${id}/read`, {
      method: "POST",
    });
    expect(res.status).toBe(403);
    expect(await res.text()).toBe("Forbidden");
    expect(notificationList.parse(await (await get()).json()).unreadCount).toBe(1);
  });
});

describe("POST /api/orgs/:orgId/notifications/read-all", () => {
  it("marks every unread notification of the member read and says how many", async () => {
    await notifyTimes(3);
    await notifyTimes(1, OTHER_USER);
    const readAll = () =>
      appFor(USER).request(`/api/orgs/${ORG}/notifications/read-all`, JSON_WRITE);

    const res = await readAll();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ updated: 3 });
    expect(await (await readAll()).json()).toEqual({ updated: 0 });

    const theirs = await appFor(OTHER_USER).request(`/api/orgs/${ORG}/notifications`);
    expect(notificationList.parse(await theirs.json()).unreadCount).toBe(1);
  });

  it("401s without a session and 403s outside the member's organizations", async () => {
    const url = (orgId: string) => `/api/orgs/${orgId}/notifications/read-all`;
    expect((await appFor(null).request(url(ORG), JSON_WRITE)).status).toBe(401);
    expect((await appFor(USER).request(url(STRANGER_ORG), JSON_WRITE)).status).toBe(403);
  });
});
