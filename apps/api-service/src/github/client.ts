/** Repository metadata, normalised to what this product needs. */
export interface GithubRepoMetadata {
  /** GitHub's numeric id as a string — stable across renames. */
  githubId: string;
  fullName: string;
  visibility: "public" | "private";
  defaultBranch: string;
  /** Repository size in KB as reported by GitHub, for the size Guardrail. */
  sizeKb: number;
  cloneUrl: string;
  /** The owner's one-line description, or null when GitHub has none (or only blanks). */
  description: string | null;
  /** The language GitHub detected most of, or null when it detected none. */
  language: string | null;
  /** How many accounts starred the repository. */
  stars: number;
}

/** A GitHub account, as `GET /users/{username}` describes it. */
export interface GithubUser {
  /** GitHub's numeric id as a string: stable across renames. */
  githubId: string;
  /** The username, as GitHub spells it. */
  login: string;
  /** "User" for a person's account, "Organization" for a GitHub organization. */
  type: string;
}

/**
 * GitHub refused the signed-in user's OAuth token (401 "Bad credentials"): it
 * expired or was revoked. A renewal may give a token GitHub accepts; when it
 * cannot, only signing in again does. Names no token.
 */
export class GithubUserTokenRejectedError extends Error {
  override readonly name = "GithubUserTokenRejectedError";
}

/**
 * GitHub minted no token for an installation of the GitHub App, or refused the one it minted:
 * the App was removed from that account, the installation was suspended, or the token was
 * revoked. A read of public data can go on with another credential. Names no token.
 */
export class GithubInstallationUnavailableError extends Error {
  override readonly name = "GithubInstallationUnavailableError";
}

/**
 * Who a read of GitHub is made as: an installation of the GitHub App, with a token minted for
 * it, or a member, with their GitHub sign-in token (anonymously when it is null).
 */
export type GithubReader = { installationId: string } | { userToken: string | null };

/**
 * Everything this product needs from GitHub. Implemented by the real Octokit
 * client and by fakes in tests — no feature code imports Octokit directly.
 */
export interface GithubClient {
  /**
   * Metadata for a repo, read as `reader`. Any installation token and any user
   * token read every public repository, and a private one only when the reader
   * was granted it; GitHub answers 404 for any other, as for a repository that
   * does not exist, and this returns null. Sign-in asks only for read:user and
   * user:email, with no repo scope, so a user token sees public repositories
   * only. Throws GithubUserTokenRejectedError when GitHub refuses a user token,
   * and GithubInstallationUnavailableError when it mints no token for the
   * installation or refuses the one it minted.
   */
  getRepo(reader: GithubReader, owner: string, repo: string): Promise<GithubRepoMetadata | null>;
  /**
   * Metadata for a repo, read through one GitHub App installation. Null when
   * the installation was not granted the repo, which GitHub reports exactly
   * like a repo that does not exist.
   */
  getRepoAsInstallation(
    installationId: string,
    owner: string,
    repo: string,
  ): Promise<GithubRepoMetadata | null>;
  /**
   * The GitHub account a username names, read as `reader`: public metadata only. GitHub matches
   * the username ignoring case. Null when no account has it. Throws as getRepo does.
   */
  getUserByLogin(reader: GithubReader, login: string): Promise<GithubUser | null>;
  /** The GitHub account an installation belongs to. */
  getInstallationAccount(installationId: string): Promise<{ login: string } | null>;
  /** A short-lived (1 hour) token for git operations. Never persist it. */
  mintInstallationToken(installationId: string): Promise<string>;
}
