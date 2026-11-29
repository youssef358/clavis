import { randomUUID } from "node:crypto";
import { apiError, wikiPageResponse, wikiView } from "@clavis/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "../src/db/client.js";
import { createApp } from "../src/http/app.js";
import type { SessionUser } from "../src/auth/org-context.js";
import { resetTestDb, seedOrganizations, seedUser, setupTestDb } from "./helpers/test-db.js";
import { insertRepo, planned, publishWiki, storedPage } from "./helpers/wiki-fixture.js";

const ORG = "org_wiki";
const OTHER_ORG = "org_wiki_other";
const USER = "user_wiki";
const OTHER_USER = "user_wiki_other";

const OVERVIEW_MD = "# Overview\r\n\r\nWhat it is. Café ✓\n";
const LLMS_TXT = "# Acme/Public-Lib\n\n> What it is.\n\n## Pages\n\n- [Overview](./overview.md)\n";
const LLMS_FULL_TXT = "# Acme/Public-Lib\n\n<!-- page: overview -->\n# Overview\n";

let db: Db;
let close: () => Promise<void>;
/** In ORG's Workspace, public, with a public wiki; its canonical name has capitals. */
let publicLib: string;
/** In ORG's Workspace, private, with ORG's private wiki. */
let privateApp: string;
/** Public with a public wiki, in OTHER_ORG's Workspace only. */
let elsewhere: string;
/** In ORG's Workspace, public, with no wiki yet. */
let empty: string;

/** Who the session says is signed in. Each test sets it; public routes must never ask. */
const getSession = vi.fn<(headers: Headers) => Promise<SessionUser | null>>();

function signedIn(userId: string | null) {
  getSession.mockImplementation(() => Promise.resolve(userId ? { user: { id: userId } } : null));
}

const app = () => createApp({ auth: null, db, getSession });

function get(path: string) {
  return app().request(path);
}

/** A 404 with its error code, parsed as the web-app parses error bodies. */
async function expectMissing(res: Response, error: string) {
  expect(res.status).toBe(404);
  expect(apiError.parse(await res.json())).toMatchObject({ error });
}

function expectHeaders(res: Response, cacheControl: string) {
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  expect(res.headers.get("cache-control")).toBe(cacheControl);
}

beforeAll(async () => {
  ({ db, close } = setupTestDb());
  await resetTestDb();
  await seedOrganizations([ORG, OTHER_ORG]);
  await seedUser(USER, [ORG]);
  await seedUser(OTHER_USER, [OTHER_ORG]);

  const outline = {
    pages: [
      planned("overview", "overview", "What it is."),
      planned("architecture", "architecture"),
      planned("dropped-topic", "topic"),
    ],
  };
  const pages = [storedPage("overview", 0, OVERVIEW_MD), storedPage("architecture", 1)];

  publicLib = await insertRepo(db, {
    fullName: "Acme/Public-Lib",
    visibility: "public",
    orgs: [ORG],
  });
  await publishWiki(db, {
    repoId: publicLib,
    orgId: null,
    outline,
    pages,
    llmsTxt: LLMS_TXT,
    llmsFullTxt: LLMS_FULL_TXT,
  });

  privateApp = await insertRepo(db, {
    fullName: "acme/private-app",
    visibility: "private",
    orgs: [ORG],
  });
  await publishWiki(db, { repoId: privateApp, orgId: ORG, outline, pages });

  elsewhere = await insertRepo(db, {
    fullName: "acme/elsewhere",
    visibility: "public",
    orgs: [OTHER_ORG],
  });
  await publishWiki(db, { repoId: elsewhere, orgId: null });

  empty = await insertRepo(db, { fullName: "acme/empty", visibility: "public", orgs: [ORG] });
});

afterAll(async () => {
  await close();
});

beforeEach(() => {
  getSession.mockReset();
  signedIn(USER);
});

describe("org wiki routes", () => {
  it("serves the Workspace's wiki: a public repository's public revision", async () => {
    const res = await get(`/api/orgs/${ORG}/repos/${publicLib}/wiki`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/^application\/json/);
    expectHeaders(res, "private, no-store");
    const view = wikiView.parse(await res.json());
    expect(view.repo).toEqual({ repoId: publicLib, fullName: "Acme/Public-Lib" });
    expect(view.revision.scope).toBe("public");
    expect(view.pages.map((page) => page.slug)).toEqual(["overview", "architecture"]);
  });

  it("serves the Organization's own private wiki", async () => {
    const res = await get(`/api/orgs/${ORG}/repos/${privateApp}/wiki`);
    expect(res.status).toBe(200);
    expect(wikiView.parse(await res.json()).revision.scope).toBe("org");
  });

  it("serves a page with the table of contents", async () => {
    const res = await get(`/api/orgs/${ORG}/repos/${privateApp}/wiki/pages/overview`);
    expect(res.status).toBe(200);
    expectHeaders(res, "private, no-store");
    const body = wikiPageResponse.parse(await res.json());
    expect(body.page.markdown).toBe(OVERVIEW_MD);
    expect(body.wiki.revision.scope).toBe("org");
  });

  it("serves the raw files as text, the stored markdown byte for byte", async () => {
    const base = `/api/orgs/${ORG}/repos/${publicLib}/wiki/files`;
    for (const [file, type, text] of [
      ["llms.txt", "text/plain; charset=utf-8", LLMS_TXT],
      ["llms-full.txt", "text/plain; charset=utf-8", LLMS_FULL_TXT],
      ["overview.md", "text/markdown; charset=utf-8", OVERVIEW_MD],
    ] as const) {
      const res = await get(`${base}/${file}`);
      expect(res.status, file).toBe(200);
      expect(res.headers.get("content-type")).toBe(type);
      expectHeaders(res, "private, no-store");
      expect(Buffer.from(await res.arrayBuffer()).equals(Buffer.from(text, "utf8"))).toBe(true);
    }
  });

  it("answers 404 not_in_workspace for a repository outside the Workspace, even a public one", async () => {
    // elsewhere's wiki is public and served at its public route, but ORG never
    // added it: the org URL is the Workspace's view.
    for (const path of ["wiki", "wiki/pages/overview", "wiki/files/llms.txt"]) {
      for (const repoId of [elsewhere, randomUUID(), "not-a-uuid"]) {
        const res = await get(`/api/orgs/${ORG}/repos/${repoId}/${path}`);
        await expectMissing(res, "not_in_workspace");
        expectHeaders(res, "private, no-store");
      }
    }
    expect((await get("/api/public/wiki/acme/elsewhere")).status).toBe(200);
  });

  it("answers 404 no_wiki before looking at the page or file name", async () => {
    for (const path of [
      "wiki",
      "wiki/pages/overview",
      "wiki/pages/Not-A-Slug",
      "wiki/files/llms.txt",
      "wiki/files/nothing.html",
    ]) {
      const res = await get(`/api/orgs/${ORG}/repos/${empty}/${path}`);
      await expectMissing(res, "no_wiki");
      expectHeaders(res, "private, no-store");
    }
  });

  it("answers 404 no_page for a dropped, unknown or malformed slug", async () => {
    for (const slug of ["dropped-topic", "missing", "Overview", "a".repeat(61), "..%2Foverview"]) {
      const res = await get(`/api/orgs/${ORG}/repos/${privateApp}/wiki/pages/${slug}`);
      await expectMissing(res, "no_page");
    }
  });

  it("answers 404 no_file for any other file name", async () => {
    for (const file of ["missing.md", "dropped-topic.md", "Overview.md", "x.txt", "llms.md"]) {
      const res = await get(`/api/orgs/${ORG}/repos/${privateApp}/wiki/files/${file}`);
      await expectMissing(res, "no_file");
    }
  });

  it("keeps orgContext's 401 and 403 in front of every wiki route, with the wiki's headers", async () => {
    for (const path of [
      `/api/orgs/${ORG}/repos/${publicLib}/wiki`,
      `/api/orgs/${ORG}/repos/${publicLib}/wiki/pages/overview`,
      `/api/orgs/${ORG}/repos/${publicLib}/wiki/files/llms.txt`,
    ]) {
      signedIn(null);
      const unauthenticated = await get(path);
      expect(unauthenticated.status).toBe(401);
      expectHeaders(unauthenticated, "private, no-store");
      signedIn(OTHER_USER);
      const forbidden = await get(path);
      expect(forbidden.status).toBe(403);
      expectHeaders(forbidden, "private, no-store");
    }
  });
});

describe("public wiki routes", () => {
  it("serve a public wiki to anyone, without ever reading a session", async () => {
    signedIn(null);
    const res = await get("/api/public/wiki/Acme/Public-Lib");
    expect(res.status).toBe(200);
    expectHeaders(res, "public, max-age=300");
    const view = wikiView.parse(await res.json());
    expect(view.repo).toEqual({ repoId: publicLib, fullName: "Acme/Public-Lib" });
    expect(view.revision.scope).toBe("public");

    const page = await get("/api/public/wiki/Acme/Public-Lib/pages/overview");
    expect(page.status).toBe(200);
    expectHeaders(page, "public, max-age=300");
    expect(wikiPageResponse.parse(await page.json()).page.markdown).toBe(OVERVIEW_MD);

    expect(getSession).not.toHaveBeenCalled();
  });

  it("find the repository whatever the case, and name its canonical spelling", async () => {
    const res = await get("/api/public/wiki/acme/public-lib");
    expect(res.status).toBe(200);
    expect(wikiView.parse(await res.json()).repo.fullName).toBe("Acme/Public-Lib");
  });

  it("serve the raw files with public caching", async () => {
    for (const [file, type, text] of [
      ["llms.txt", "text/plain; charset=utf-8", LLMS_TXT],
      ["llms-full.txt", "text/plain; charset=utf-8", LLMS_FULL_TXT],
      ["overview.md", "text/markdown; charset=utf-8", OVERVIEW_MD],
    ] as const) {
      const res = await get(`/api/public/wiki/acme/public-lib/files/${file}`);
      expect(res.status, file).toBe(200);
      expect(res.headers.get("content-type")).toBe(type);
      expectHeaders(res, "public, max-age=300");
      expect(await res.text()).toBe(text);
    }
  });

  it("answer 404 no_wiki for a private repository, one with no wiki, or an unknown name", async () => {
    for (const name of ["acme/private-app", "acme/empty", "acme/nothing-here"]) {
      for (const path of ["", "/pages/overview", "/files/llms.txt", "/files/overview.md"]) {
        const res = await get(`/api/public/wiki/${name}${path}`);
        await expectMissing(res, "no_wiki");
        // A 404 is not cached: the wiki may be published a moment later.
        expectHeaders(res, "no-store");
      }
    }
  });

  it("answer 404 no_page and no_file for what the wiki does not have", async () => {
    for (const slug of ["dropped-topic", "Overview", "missing"]) {
      await expectMissing(await get(`/api/public/wiki/acme/public-lib/pages/${slug}`), "no_page");
    }
    for (const file of ["missing.md", "x.txt", "..%2Fllms.txt", "llms.md"]) {
      await expectMissing(await get(`/api/public/wiki/acme/public-lib/files/${file}`), "no_file");
    }
  });

  it("answer a cross-site read: a public wiki may be fetched from anywhere", async () => {
    signedIn(null);
    const res = await app().request("/api/public/wiki/acme/public-lib", {
      headers: { origin: "https://evil.example", "sec-fetch-site": "cross-site" },
    });
    expect(res.status).toBe(200);
    expect(getSession).not.toHaveBeenCalled();
  });
});
