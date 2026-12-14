import type { GenerationStatus, WorkspaceRepoList } from "@clavis/shared";
import { z } from "zod";
import type { WikiBase } from "@/lib/wiki/paths";

// The Workspace's addresses and polling rule, shared by its Server Components (the pages) and
// its Client Components (the list, the status, the forms).

/** How often the dashboard reads a Generation's status again while one runs. */
export const GENERATION_POLL_MS = 3_000;

/**
 * How long the dashboard keeps polling after it started a Generation (an add or a Refresh)
 * although no run shows yet. The API answers once Temporal has accepted the workflow, and the
 * run row is written a moment later by the workflow's first activity; an attempt refused there
 * (a quota) writes no run at all, only the notification this window lets the page pick up.
 */
export const START_GRACE_MS = 30_000;

/**
 * SWR's refresh interval for the Workspace list or one repository's status: every
 * GENERATION_POLL_MS while a Generation runs, or while one was just started; else 0, no
 * polling (focus still revalidates).
 */
export function pollInterval(
  data: WorkspaceRepoList | GenerationStatus | undefined,
  awaitingStart = false,
): number {
  if (awaitingStart) return GENERATION_POLL_MS;
  if (data === undefined) return 0;
  const statuses = "repos" in data ? data.repos.map((repo) => repo.generation) : [data];
  return statuses.some((status) => status.running !== null) ? GENERATION_POLL_MS : 0;
}

const segment = encodeURIComponent;

/**
 * GET: the Workspace list (workspaceRepoList). POST { ref, generate? }: add a repository
 * (repoAdded); generate: false adds a public one whose public wiki is served, with no
 * Generation.
 */
export function workspaceApiPath(orgId: string): string {
  return `/api/orgs/${segment(orgId)}/repos`;
}

/** GET: one repository's Generation status (generationStatus). */
export function generationApiPath(orgId: string, repoId: string): string {
  return `${workspaceApiPath(orgId)}/${segment(repoId)}/generation`;
}

/** POST: start a Refresh (generationStarted, 202). */
export function refreshApiPath(orgId: string, repoId: string): string {
  return `${workspaceApiPath(orgId)}/${segment(repoId)}/refresh`;
}

/** PUT: a private repository's refresh schedule, an admin's to set (refreshSchedule). */
export function refreshScheduleApiPath(orgId: string, repoId: string): string {
  return `${workspaceApiPath(orgId)}/${segment(repoId)}/refresh-schedule`;
}

/** GET: the wiki a member is served, with its table of contents (wikiView). */
export function repoWikiApiPath(orgId: string, repoId: string): string {
  return `${workspaceApiPath(orgId)}/${segment(repoId)}/wiki`;
}

/** GET: where to install the GitHub App for this Organization (installUrl). */
export function installUrlApiPath(orgId: string): string {
  return `/api/orgs/${segment(orgId)}/github/install-url`;
}

/**
 * `path` with the repository the reader asked to add (`add=`) carried along, after any query
 * `path` already has; `path` for none.
 */
export function withSuggestion(path: string, suggested: string): string {
  if (suggested === "") return path;
  return `${path}${path.includes("?") ? "&" : "?"}${new URLSearchParams({ add: suggested })}`;
}

/** The Workspace page. The session's account names the Organization. */
export function workspacePath(): string {
  return "/workspace";
}

/** Where a repository's pages sit, which belong to the Workspace. */
export const REPOS_PATH = "/repos";

/** A repository's page in the Workspace, by its "owner/name": each part one encoded segment. */
export function repoPagePath(fullName: string): string {
  return `${REPOS_PATH}/${fullName.split("/").map(segment).join("/")}`;
}

/** GET: the Workspace entry named owner/repo (workspaceRepoName); 404 when it holds none. */
export function workspaceRepoApiPath(orgId: string, owner: string, repo: string): string {
  return `/api/orgs/${segment(orgId)}/workspace/${segment(owner)}/${segment(repo)}`;
}

/** The longest repository reference the add form takes. */
export const REPO_REF_MAX_LENGTH = 300;

/**
 * `?add=` as home and the Workspace read it: the repository a reader asked to add
 * from outside the Workspace (the public listing's "Add it to your Workspace"), which fills in
 * the add form. Its first value, trimmed and cut to the form's length; "" for none.
 */
export function suggestedRepository(value: string | string[] | undefined): string {
  const first = Array.isArray(value) ? value[0] : value;
  return (first ?? "").trim().slice(0, REPO_REF_MAX_LENGTH);
}

/**
 * Where a signed-in reader goes to add `ref` from a public page: home, which sends them on to
 * their Workspace with the add form filled in (`?add=`), or, while they have no Organization
 * yet, to the invitations open to them.
 */
export function addRepositoryPath(ref: string): string {
  return withSuggestion("/", suggestedRepository(ref));
}

/** The Organization's settings: its LLM Configuration. */
export function settingsPath(): string {
  return "/settings";
}

/**
 * Where a member reads the repository's wiki: the Workspace's own view of it, its pages named
 * by the repository's "owner/name", its API route and raw files by the ids.
 */
export function orgWikiBase(orgId: string, repoId: string, fullName: string): WikiBase {
  return { kind: "org", orgId, repoId, fullName };
}

/** Where anyone reads a public wiki, from the repository's "owner/name"; null for anything else. */
export function publicWikiBase(fullName: string): Extract<WikiBase, { kind: "public" }> | null {
  const [owner, repo, ...rest] = fullName.split("/");
  if (!owner || !repo || rest.length > 0) return null;
  return { kind: "public", owner, repo };
}

/**
 * The install-url route's body. Not in @clavis/shared, whose contracts predate the web-app's
 * use of this route. The URL must be GitHub's own, over https: the page puts it in a link.
 */
export const installUrl = z.strictObject({
  url: z.url({ protocol: /^https$/, hostname: /^github\.com$/ }),
});

/** What the API's GitHub setup redirect reports (`?github=…` on the Workspace). */
export type GithubOutcome = "installed" | "claimed" | "updated";

export interface GithubBannerText {
  outcome: GithubOutcome;
  title: string;
  message: string;
}

const GITHUB_OUTCOMES: Record<GithubOutcome, Omit<GithubBannerText, "outcome">> = {
  installed: {
    title: "GitHub App installed",
    message:
      "You can now add the repositories you granted it to this organization, private ones included.",
  },
  claimed: {
    title: "Installation not connected",
    message:
      "That GitHub App installation already belongs to another organization in Clavis, so nothing changed here.",
  },
  updated: {
    title: "Installation updated",
    message: "GitHub saved the changes to the App's installation.",
  },
};

/** The banner for `?github=<value>`: one of the three outcomes, or null for anything else. */
export function githubBanner(value: string | string[] | undefined): GithubBannerText | null {
  if (typeof value !== "string" || !Object.hasOwn(GITHUB_OUTCOMES, value)) return null;
  const outcome = value as GithubOutcome;
  return { outcome, ...GITHUB_OUTCOMES[outcome] };
}
