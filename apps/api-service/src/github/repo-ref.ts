export interface RepoRef {
  owner: string;
  repo: string;
}

// GitHub allows alphanumerics, hyphen, underscore and dot in both segments.
const SEGMENT = /^[A-Za-z0-9._-]+$/;

/**
 * Parses the ways a user might name a GitHub repository — a browser URL, a
 * clone URL, an SSH remote, or plain `owner/repo` — into {owner, repo}.
 * Returns null for anything not on github.com or not shaped like a repo, so
 * callers never hand unvalidated text to the API or to git.
 */
export function parseRepoRef(input: string): RepoRef | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  let path = trimmed;

  const ssh = /^git@github\.com:(.+)$/.exec(trimmed);
  if (ssh) {
    path = ssh[1]!;
  } else if (/^(https?:\/\/)?(www\.)?github\.com\//i.test(trimmed)) {
    path = trimmed.replace(/^(https?:\/\/)?(www\.)?github\.com\//i, "");
  } else if (/^[a-z]+:\/\//i.test(trimmed)) {
    // An absolute URL on some other host.
    return null;
  }

  const segments = path.split("/").filter(Boolean);
  // A browser URL may carry /tree/main/... after owner/repo; ignore the tail,
  // but a bare `owner/repo/extra` with no known keyword is a typo, not a repo.
  if (segments.length > 2 && segments[2] !== "tree" && segments[2] !== "blob") return null;
  if (segments.length < 2) return null;

  const owner = segments[0]!;
  const repo = segments[1]!.replace(/\.git$/, "");
  if (!SEGMENT.test(owner) || !SEGMENT.test(repo)) return null;
  if (owner === "." || owner === ".." || repo === "." || repo === "..") return null;

  return { owner, repo };
}
