import { describe, expect, it } from "vitest";
import {
  GENERATION_POLL_MS,
  generationApiPath,
  githubBanner,
  installUrl,
  installUrlApiPath,
  orgWikiBase,
  pollInterval,
  publicWikiBase,
  refreshApiPath,
  repoPagePath,
  repoWikiApiPath,
  settingsPath,
  withSuggestion,
  workspaceApiPath,
  workspacePath,
  workspaceRepoApiPath,
} from "@/lib/workspace";
import { finished, list, repo, running, status } from "./helpers/workspace";

describe("pollInterval", () => {
  it("polls every 3 s while any repository's Generation runs, and not otherwise", () => {
    expect(GENERATION_POLL_MS).toBe(3000);
    const idle = repo();
    const busy = repo({ repoId: "r2", generation: status({ running: running("preparing") }) });
    expect(pollInterval(list(idle, busy))).toBe(3000);
    expect(pollInterval(list(idle))).toBe(0);
    expect(pollInterval(list())).toBe(0);
  });

  it("reads one repository's status the same way", () => {
    expect(pollInterval(status({ running: running("pages", [2, 9]) }))).toBe(3000);
    expect(pollInterval(status({ lastFinished: finished("failed") }))).toBe(0);
    expect(pollInterval(undefined)).toBe(0);
  });

  it("keeps polling just after a start, before any run shows", () => {
    expect(pollInterval(list(repo()), true)).toBe(3000);
    expect(pollInterval(status(), true)).toBe(3000);
    expect(pollInterval(undefined, true)).toBe(3000);
  });
});

describe("Workspace paths", () => {
  it("builds the API and page paths", () => {
    expect(workspaceApiPath("org_a")).toBe("/api/orgs/org_a/repos");
    expect(generationApiPath("org_a", "r1")).toBe("/api/orgs/org_a/repos/r1/generation");
    expect(refreshApiPath("org_a", "r1")).toBe("/api/orgs/org_a/repos/r1/refresh");
    expect(repoWikiApiPath("org_a", "r1")).toBe("/api/orgs/org_a/repos/r1/wiki");
    expect(installUrlApiPath("org_a")).toBe("/api/orgs/org_a/github/install-url");
    expect(workspaceRepoApiPath("org_a", "acme", "widgets")).toBe(
      "/api/orgs/org_a/workspace/acme/widgets",
    );
    expect(workspacePath()).toBe("/workspace");
    expect(settingsPath()).toBe("/settings");
    expect(repoPagePath("acme/widgets")).toBe("/repos/acme/widgets");
  });

  it("names a member's wiki by the repository's ids and its name", () => {
    expect(orgWikiBase("org_a", "r1", "acme/widgets")).toEqual({
      kind: "org",
      orgId: "org_a",
      repoId: "r1",
      fullName: "acme/widgets",
    });
  });

  it("encodes every id it puts in a path", () => {
    expect(workspaceApiPath("a/../b")).toBe("/api/orgs/a%2F..%2Fb/repos");
    expect(refreshApiPath("o", "r?x#y")).toBe("/api/orgs/o/repos/r%3Fx%23y/refresh");
    expect(repoPagePath("o?x/r#y")).toBe("/repos/o%3Fx/r%23y");
    expect(workspaceRepoApiPath("o/x", "a?b", "c#d")).toBe("/api/orgs/o%2Fx/workspace/a%3Fb/c%23d");
  });

  it("carries the repository to add on to a page, and nothing for none", () => {
    expect(withSuggestion("/workspace", "")).toBe("/workspace");
    expect(withSuggestion("/invitations", "fastify/fastify")).toBe(
      "/invitations?add=fastify%2Ffastify",
    );
    expect(withSuggestion("/workspace?github=updated", "flask")).toBe(
      "/workspace?github=updated&add=flask",
    );
  });

  it("reads a public wiki's base from owner/name only", () => {
    expect(publicWikiBase("sindresorhus/is")).toEqual({
      kind: "public",
      owner: "sindresorhus",
      repo: "is",
    });
    for (const odd of ["is", "/is", "sindresorhus/", "a/b/c", ""]) {
      expect(publicWikiBase(odd), odd).toBeNull();
    }
  });
});

describe("githubBanner", () => {
  it("names each outcome of GitHub's redirect back", () => {
    expect(githubBanner("installed")).toMatchObject({
      outcome: "installed",
      title: "GitHub App installed",
    });
    expect(githubBanner("claimed")?.message).toBe(
      "That GitHub App installation already belongs to another organization in Clavis, so nothing changed here.",
    );
    expect(githubBanner("updated")?.title).toBe("Installation updated");
  });

  it("ignores anything else, a repeated parameter included", () => {
    for (const value of [undefined, "", "INSTALLED", "toString", "__proto__", ["installed"]]) {
      expect(githubBanner(value), String(value)).toBeNull();
    }
  });
});

describe("installUrl", () => {
  it("accepts the URL api-service builds", () => {
    const url = "https://github.com/apps/clavis-dev/installations/new?state=org_a";
    expect(installUrl.parse({ url })).toEqual({ url });
  });

  it("refuses a link anywhere but GitHub over https", () => {
    for (const url of [
      "http://github.com/apps/x/installations/new",
      "https://github.com.evil.example/apps/x",
      "https://evil.example/apps/x",
      "javascript:alert(1)",
      "/workspace",
    ]) {
      expect(installUrl.safeParse({ url }).success, url).toBe(false);
    }
  });
});
