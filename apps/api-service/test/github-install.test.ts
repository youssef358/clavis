import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import type { GithubClient } from "../src/github/client.js";
import type { Db } from "../src/db/client.js";
import { listInstallations } from "../src/github/installations.js";
import {
  resetTestDb,
  seedMember,
  seedOrganizations,
  seedUser,
  setupTestDb,
} from "./helpers/test-db.js";

const ORG = "org_install";
/** Another org, whose member tries to claim ORG's installation. */
const SECOND_ORG = "org_install_second";
const OTHER_ORG = "org_other";
/** An org id with characters a URL must escape: the redirect must never carry `state`, whatever it holds. */
const ODD_ORG = "org install/?#2";
const USER = "user_install";
/** The member of SECOND_ORG. */
const SECOND_USER = "user_install_second";
/** The member of ODD_ORG. */
const ODD_USER = "user_install_odd";
/** A member of ORG who is not an admin. */
const PLAIN_MEMBER = "user_install_member";

let db: Db;
let close: () => Promise<void>;

const fakeGithub: GithubClient = {
  getRepo: () => Promise.resolve(null),
  getRepoAsInstallation: () => Promise.resolve(null),
  // The GithubClient contract: an installation GitHub does not know is null.
  // The real client must turn GitHub's 404 into exactly that; that half is
  // tested against GitHub's actual responses in github-client.test.ts.
  getUserByLogin: () => Promise.resolve(null),
  getInstallationAccount: (id) => Promise.resolve(id === "42" ? { login: "acme-inc" } : null),
  mintInstallationToken: () => Promise.resolve("ghs_faketoken"),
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
      // Nobody in this file signed in with GitHub: no account row, so no token.
      userToken: () => Promise.resolve(null),
    },
    getSession: () => Promise.resolve(userId ? { user: { id: userId } } : null),
  });
}

beforeAll(async () => {
  ({ db, close } = setupTestDb());
  await resetTestDb();
  await seedOrganizations([ORG, SECOND_ORG, OTHER_ORG, ODD_ORG]);
  await seedUser(USER, [ORG]);
  await seedUser(SECOND_USER, [SECOND_ORG]);
  await seedUser(ODD_USER, [ODD_ORG]);
  await seedMember(PLAIN_MEMBER, ORG, "member");
});

afterAll(async () => {
  await close();
});

describe("GET /api/orgs/:orgId/github/install-url", () => {
  it("401s without a session", async () => {
    const res = await appFor(null).request(`/api/orgs/${ORG}/github/install-url`);
    expect(res.status).toBe(401);
  });

  it("returns the install url with the org as state", async () => {
    const res = await appFor(USER).request(`/api/orgs/${ORG}/github/install-url`);
    expect(res.status).toBe(200);
    const { url } = (await res.json()) as { url: string };
    expect(url).toContain("https://github.com/apps/clavis-test/installations/new");
    expect(url).toContain(`state=${ORG}`);
  });

  it("refuses a member who is not an admin: installing the GitHub App is an admin's", async () => {
    const res = await appFor(PLAIN_MEMBER).request(`/api/orgs/${ORG}/github/install-url`);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: "forbidden_role" });
  });
});

describe("GET /api/github/setup", () => {
  it("401s without a session", async () => {
    const res = await appFor(null).request("/api/github/setup?installation_id=42&state=" + ORG);
    expect(res.status).toBe(401);
  });

  it("sends GitHub's update redirect (no state) home, signed in or out, recording nothing", async () => {
    // "Redirect on update": GitHub sends the browser here after a change to an
    // installation's repositories, with no `state`. There is nothing to record:
    // the installation is already linked, and grants are re-read on every use.
    for (const userId of [null, USER]) {
      const res = await appFor(userId).request(
        "/api/github/setup?installation_id=42&setup_action=update",
      );
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe("/?github=updated");
    }
    expect(await listInstallations(db, ORG)).toEqual([]);
  });

  it("keeps a JSON 400 for an install redirect without state", async () => {
    // GitHub's own Install button sends no state; only the link from
    // /github/install-url carries the org.
    const res = await appFor(USER).request(
      "/api/github/setup?installation_id=42&setup_action=install",
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "missing state" });
  });

  it("403s when the state names an org the user does not belong to", async () => {
    const res = await appFor(USER).request(
      "/api/github/setup?installation_id=42&state=" + OTHER_ORG,
    );
    expect(res.status).toBe(403);
  });

  it("refuses to record an installation for a member who is not an admin", async () => {
    const res = await appFor(PLAIN_MEMBER).request(
      "/api/github/setup?installation_id=42&setup_action=install&state=" + ORG,
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: "forbidden_role" });
    expect(await listInstallations(db, ORG)).toEqual([]);
  });

  it("400s without an installation_id", async () => {
    const res = await appFor(USER).request("/api/github/setup?state=" + ORG);
    expect(res.status).toBe(400);
  });

  it("400s on a non-numeric installation_id, before asking GitHub", async () => {
    const res = await appFor(USER).request("/api/github/setup?installation_id=abc&state=" + ORG);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid installation_id" });
  });

  it("404s for an installation GitHub does not know", async () => {
    const res = await appFor(USER).request("/api/github/setup?installation_id=999&state=" + ORG);
    expect(res.status).toBe(404);
  });

  it("records the installation for the org and sends the browser to the Workspace", async () => {
    const res = await appFor(USER).request(
      "/api/github/setup?installation_id=42&setup_action=install&state=" + ORG,
    );
    // Relative: the browser came through the web-app's origin, which proxies
    // /api/*, so the Workspace page is on the same origin.
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/workspace?github=installed");
    expect(await listInstallations(db, ORG)).toEqual([
      { orgId: ORG, installationId: "42", accountLogin: "acme-inc" },
    ]);
  });

  it("is idempotent when GitHub redirects twice", async () => {
    const res = await appFor(USER).request("/api/github/setup?installation_id=42&state=" + ORG);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/workspace?github=installed");
    expect(await listInstallations(db, ORG)).toHaveLength(1);
  });

  it("sends the browser back with github=claimed when another org owns the installation, and leaves it there", async () => {
    // SECOND_ORG's member passes the membership check: only ownership of the
    // installation decides. One installation belongs to exactly one org.
    const res = await appFor(SECOND_USER).request(
      "/api/github/setup?installation_id=42&state=" + SECOND_ORG,
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/workspace?github=claimed");

    const owner = await listInstallations(db, ORG);
    const second = await listInstallations(db, SECOND_ORG);
    expect(owner.map((i) => i.installationId)).toEqual(["42"]);
    expect(second).toEqual([]);
  });

  it("keeps an odd org id out of the redirect", async () => {
    // `state` came from the browser; the Location never carries it.
    const res = await appFor(ODD_USER).request(
      "/api/github/setup?installation_id=42&state=" + encodeURIComponent(ODD_ORG),
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/workspace?github=claimed");
  });
});
