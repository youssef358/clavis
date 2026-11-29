import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "../src/db/client.js";
import type { GithubClient, GithubRepoMetadata } from "../src/github/client.js";
import { createApp, type AppDeps } from "../src/http/app.js";
import type { SessionUser } from "../src/auth/org-context.js";
import { resetTestDb, seedOrganizations, seedUser, setupTestDb } from "./helpers/test-db.js";

const ORG = "org_csrf";
const USER = "user_csrf";
/**
 * Where requests arrive: the web-app serves the public origin and rewrites
 * /api/* to api-service's own port, so the request URL's origin is never the
 * one the browser's Origin header names.
 */
const API = "http://localhost:3001";
/** AppDeps.publicOrigin's default: the web-app's origin in development. */
const PUBLIC_ORIGIN = "http://localhost:3000";

let db: Db;
let close: () => Promise<void>;

function publicRepo(githubId: string, fullName: string): GithubRepoMetadata {
  return {
    githubId,
    fullName,
    visibility: "public",
    defaultBranch: "main",
    sizeKb: 10,
    cloneUrl: `https://github.com/${fullName}.git`,
    description: null,
    language: null,
    stars: 0,
  };
}

/** Added by the JSON request that passes. */
const lib = publicRepo("7001", "acme/csrf-lib");
/** Named by the forged text/plain form, which must add nothing. */
const forged = publicRepo("7002", "acme/csrf-forged");

/** GitHub as the login token sees it: public repositories. */
const fakeGithub: GithubClient = {
  getRepo: (_reader, owner, repo) =>
    Promise.resolve([lib, forged].find((r) => r.fullName === `${owner}/${repo}`) ?? null),
  getRepoAsInstallation: () => Promise.resolve(null),
  getUserByLogin: () => Promise.resolve(null),
  getInstallationAccount: () => Promise.resolve(null),
  mintInstallationToken: () => Promise.reject(new Error("the API never mints a token")),
};

const getSession = vi.fn<(headers: Headers) => Promise<SessionUser | null>>(() =>
  Promise.resolve({ user: { id: USER } }),
);

function appWith(deps: Partial<AppDeps> = {}) {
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
    getSession,
    ...deps,
  });
}

const FORM = { "content-type": "application/x-www-form-urlencoded" };

/** The add-repository route, posted as a form: its handler reads JSON only. */
function postForm(headers: Record<string, string>, deps?: Partial<AppDeps>) {
  return appWith(deps).request(`${API}/api/orgs/${ORG}/repos`, {
    method: "POST",
    headers: { ...FORM, ...headers },
    body: "ref=acme%2Fcsrf-lib",
  });
}

/** The handler's answer to a body that is not JSON: proof the request got past CSRF. */
async function expectReachedRoute(res: Response) {
  expect(res.status).toBe(400);
  expect(await res.json()).toEqual({ error: "missing ref" });
}

async function expectRefused(res: Response) {
  expect(res.status).toBe(403);
  // hono/csrf's own refusal: plain text, not the orgContext's JSON 403.
  expect(await res.text()).toBe("Forbidden");
}

beforeAll(async () => {
  ({ db, close } = setupTestDb());
  await resetTestDb();
  await seedOrganizations([ORG]);
  await seedUser(USER, [ORG]);
});

afterAll(async () => {
  await close();
});

beforeEach(() => {
  getSession.mockClear();
});

describe("CSRF on /api/orgs/*", () => {
  it("refuses a form post with no Origin, before the session is looked up", async () => {
    await expectRefused(await postForm({}));
    expect(getSession).not.toHaveBeenCalled();
  });

  it("refuses a form post from any origin but the public one", async () => {
    // The API's own origin included: through the rewrite it is the request
    // URL's origin, which hono/csrf trusts when no origin is configured.
    for (const origin of [
      "https://evil.example",
      API,
      "null",
      "http://localhost:3000.evil.example",
    ]) {
      await expectRefused(await postForm({ origin }));
    }
  });

  it("treats text/plain, multipart and a missing content-type as form posts", async () => {
    const url = `${API}/api/orgs/${ORG}/repos`;
    const app = appWith();
    // What <form enctype="text/plain"> on another origin can send: a body that
    // parses as JSON. The route reads bodies whatever their content-type, so
    // only the CSRF check stands between this and a repository added.
    await expectRefused(
      await app.request(url, {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: JSON.stringify({ ref: forged.fullName }),
      }),
    );
    const listed = await app.request(url);
    expect(await listed.json()).toEqual({ repos: [] });
    await expectRefused(
      await app.request(url, {
        method: "POST",
        headers: { "content-type": "multipart/form-data; boundary=x" },
        body: "--x--",
      }),
    );
    // No body and no content-type, as a bodyless fetch sends it: refused.
    // The web-app's client types every write as JSON for this reason.
    const refresh = `${API}/api/orgs/${ORG}/repos/00000000-0000-0000-0000-000000000000/refresh`;
    await expectRefused(await app.request(refresh, { method: "POST" }));
  });

  it("lets a form post from the public origin through to the route", async () => {
    await expectReachedRoute(await postForm({ origin: PUBLIC_ORIGIN }));
    expect(getSession).toHaveBeenCalledOnce();
  });

  it("lets a same-origin request through on Sec-Fetch-Site alone, and no other site", async () => {
    await expectReachedRoute(await postForm({ "sec-fetch-site": "same-origin" }));
    for (const site of ["same-site", "cross-site", "none"]) {
      await expectRefused(await postForm({ "sec-fetch-site": site }));
    }
  });

  it("lets JSON through without an Origin: cross-origin JSON needs a CORS preflight, never granted", async () => {
    const res = await appWith().request(`${API}/api/orgs/${ORG}/repos`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ref: lib.fullName }),
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ fullName: lib.fullName, generation: null });
  });

  it("checks every unsafe method, not only POST", async () => {
    const app = appWith();
    for (const method of ["PUT", "PATCH", "DELETE"]) {
      const url = `${API}/api/orgs/${ORG}/csrf-probe`;
      await expectRefused(await app.request(url, { method, headers: FORM, body: "x=1" }));
      // Past CSRF and the org check, there is no such route: 404.
      const allowed = await app.request(url, {
        method,
        headers: { ...FORM, origin: PUBLIC_ORIGIN },
        body: "x=1",
      });
      expect(allowed.status).toBe(404);
    }
  });

  it("leaves reads alone, whatever their origin", async () => {
    const res = await appWith().request(`${API}/api/orgs/${ORG}/repos`, {
      headers: { origin: "https://evil.example", "sec-fetch-site": "cross-site" },
    });
    expect(res.status).toBe(200);
  });

  it("compares the Origin with the configured public origin", async () => {
    const deps = { publicOrigin: "https://clavis.example" };
    await expectReachedRoute(await postForm({ origin: "https://clavis.example" }, deps));
    await expectRefused(await postForm({ origin: PUBLIC_ORIGIN }, deps));
  });

  it("does not wrap /api/auth/* (Better Auth checks origins itself) or routes outside /api/orgs", async () => {
    // auth is null here, so nothing is mounted at /api/auth: a 404 rather than
    // a 403 shows the CSRF middleware never ran.
    const app = appWith();
    for (const path of ["/api/auth/sign-out", "/api/github/setup", "/health"]) {
      const res = await app.request(`${API}${path}`, { method: "POST", headers: FORM, body: "" });
      expect(res.status).toBe(404);
    }
  });
});
