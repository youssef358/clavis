import { eq } from "drizzle-orm";
import { organization } from "better-auth/plugins";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { KEPT_ORGANIZATION_PATHS, createAuth, disabledAuthPaths } from "../src/auth/auth.js";
import { member, organization as organizationTable, user } from "../src/db/auth-schema.js";
import type { Db } from "../src/db/client.js";
import { OAUTH_APP } from "./helpers/github-oauth.js";
import { OCTOCAT, createGithubSignInStandIn, signInWithGithub } from "./helpers/github-sign-in.js";
import { resetTestDb, seedMember, seedOrganizations, setupTestDb } from "./helpers/test-db.js";

const SECRET = "auth-config-test-secret-of-at-least-32-characters";
const PUBLIC_ORIGIN = "http://localhost:3000";

let db: Db;
let close: () => Promise<void>;

function apiAuth() {
  return createAuth({ db, auth: { secret: SECRET, baseUrl: PUBLIC_ORIGIN, github: OAUTH_APP } });
}

/** The organization plugin's endpoints that have a path (a server-only one has none). */
function pathEndpoints(): { path: string; method: string }[] {
  return Object.values(organization().endpoints).flatMap((endpoint) =>
    typeof endpoint.path === "string"
      ? [{ path: endpoint.path, method: String(endpoint.options.method) }]
      : [],
  );
}

/** The HTTP method Better Auth answers a path with: its own, and POST for /update-user. */
function methodOf(path: string): string {
  return pathEndpoints().find((endpoint) => endpoint.path === path)?.method ?? "POST";
}

/**
 * A request to one of Better Auth's endpoints, from the public origin, as the browser sends it,
 * with the endpoint's own method (a GET one answers 404 to a POST whether it is turned off or
 * not, so only its own method proves it is off).
 */
function call(path: string, cookie?: string, body?: Record<string, unknown>) {
  const method = methodOf(path);
  return apiAuth().handler(
    new Request(`${PUBLIC_ORIGIN}/api/auth${path}`, {
      method,
      headers: {
        ...(method === "GET" ? {} : { "content-type": "application/json" }),
        origin: PUBLIC_ORIGIN,
        ...(cookie ? { cookie } : {}),
      },
      ...(method === "GET"
        ? {}
        : {
            body: JSON.stringify(
              body ?? { organizationId: "org_any", name: "Renamed", slug: "renamed" },
            ),
          }),
    }),
  );
}

beforeAll(() => {
  // Better Auth writes real rows (the user, the account, the session), so this hits the test
  // database.
  ({ db, close } = setupTestDb());
});

beforeEach(async () => {
  await resetTestDb();
});

afterAll(async () => {
  await close();
});

describe("the Better Auth endpoints this app turns off", () => {
  it("are every organization endpoint but set-active, and /update-user", () => {
    const organizationPaths = pathEndpoints().map((e) => e.path);
    expect(organizationPaths).toContain("/organization/create");
    expect(organizationPaths).toContain("/organization/accept-invitation");
    expect([...disabledAuthPaths(organization())].sort()).toEqual(
      [
        "/update-user",
        ...organizationPaths.filter((path) => path !== "/organization/set-active"),
      ].sort(),
    );
    expect(KEPT_ORGANIZATION_PATHS).toEqual(["/organization/set-active"]);
    for (const path of disabledAuthPaths(organization()))
      expect(path.startsWith("/"), path).toBe(true);
  });

  it("answer 404, signed in or not, and nothing is written", async () => {
    const cookie = await signInWithGithub(apiAuth(), PUBLIC_ORIGIN);
    for (const path of disabledAuthPaths(organization())) {
      expect((await call(path)).status, path).toBe(404);
      expect((await call(path, cookie)).status, path).toBe(404);
    }
    expect(await db.select().from(organizationTable)).toEqual([]);
    expect(await db.select().from(member)).toEqual([]);
  });

  it("keep set-active, which the web-app's keep-alive calls", async () => {
    // Signed out, Better Auth answers it itself (no session), not the 404 of a path turned off.
    expect((await call("/organization/set-active")).status).not.toBe(404);

    // Signed in as a member, it answers 200 and issues the session cookie again.
    const cookie = await signInWithGithub(apiAuth(), PUBLIC_ORIGIN);
    const [signedIn] = await db.select({ id: user.id }).from(user);
    await seedOrganizations(["org_keep_alive"]);
    await seedMember(signedIn!.id, "org_keep_alive", "member");
    const res = await call("/organization/set-active", cookie, {
      organizationId: "org_keep_alive",
    });
    expect(res.status).toBe(200);
    expect(res.headers.getSetCookie().length).toBeGreaterThan(0);
  });
});

describe("the GitHub username", () => {
  async function storedLogin(): Promise<string | null> {
    const [row] = await db.select({ login: user.githubLogin }).from(user);
    return row?.login ?? null;
  }

  it("is written from GitHub's profile at sign-up", async () => {
    await signInWithGithub(apiAuth(), PUBLIC_ORIGIN);
    expect(await storedLogin()).toBe(OCTOCAT.login);
  });

  it("is written again at each sign-in, so a renamed GitHub account shows its new name", async () => {
    await signInWithGithub(apiAuth(), PUBLIC_ORIGIN);
    const renamed = { ...OCTOCAT, login: "octocat-renamed", name: "Mona Octocat" };
    await signInWithGithub(apiAuth(), PUBLIC_ORIGIN, createGithubSignInStandIn(renamed));
    const rows = await db.select({ login: user.githubLogin, name: user.name }).from(user);
    expect(rows).toEqual([{ login: "octocat-renamed", name: "Mona Octocat" }]);
    expect(await db.select().from(user).where(eq(user.githubLogin, OCTOCAT.login))).toEqual([]);
  });
});
