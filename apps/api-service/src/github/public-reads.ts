import {
  GithubInstallationUnavailableError,
  GithubUserTokenRejectedError,
  type GithubReader,
} from "./client.js";

/**
 * The credentials a read of public GitHub data may use (readPublicly): a public repository's
 * metadata, or a GitHub account's public profile.
 */
export interface PublicReadAccess {
  /**
   * An installation of the GitHub App on Clavis's own GitHub account
   * (GITHUB_APP_PLATFORM_INSTALLATION_ID), or null when none is configured.
   */
  platformInstallationId: string | null;
  /**
   * The member's GitHub sign-in token (getGithubAccessToken), renewed first when it has
   * expired. `rejected` names a token GitHub refused, to have it renewed whatever its stored
   * expiry says. Null when the member has none. Throws GithubSignInExpiredError when GitHub
   * will not renew it.
   */
  userToken: (options?: { rejected?: string }) => Promise<string | null>;
}

/**
 * Reads public GitHub data with the first credential that works, in this order:
 *
 *  1. the platform installation, Clavis's own. It serves every Organization, those with no
 *     installation included, and a token of it is minted with the App's private key whenever
 *     one is needed: there is no refresh token to lose.
 *  2. the Organization's own installations, given in `orgInstallationIds`.
 *  3. the member's sign-in token. When GitHub refuses it (401), it is renewed once and the
 *     read made once more; a second refusal, or a refused renewal, reaches the caller, which
 *     asks the member to sign in again.
 *
 * An installation GitHub mints no token for is skipped with a warning. Any other failure (an
 * outage, a rate limit) reaches the caller: another credential would meet the same GitHub.
 *
 * An installation token reads public repositories and accounts it was not granted: GitHub's
 * REST reference lists installation access tokens for "Get a repository" and "Get a user", and
 * says each "can be used without authentication ... if only public resources are requested".
 * It also reads the private repositories its installation was granted, so `read`'s caller
 * decides what a public read may accept.
 */
export async function readPublicly<T>(
  access: PublicReadAccess,
  orgInstallationIds: readonly string[],
  read: (reader: GithubReader) => Promise<T>,
): Promise<T> {
  const installations = new Set<string>(orgInstallationIds);
  if (access.platformInstallationId !== null) {
    installations.delete(access.platformInstallationId);
  }
  const order = [access.platformInstallationId, ...installations].filter((id) => id !== null);
  for (const installationId of order) {
    try {
      return await read({ installationId });
    } catch (error) {
      if (!(error instanceof GithubInstallationUnavailableError)) throw error;
      console.warn(`Public GitHub reads skip installation ${installationId}: ${error.message}`);
    }
  }

  const token = await access.userToken();
  try {
    return await read({ userToken: token });
  } catch (error) {
    if (token === null || !(error instanceof GithubUserTokenRejectedError)) throw error;
  }
  return read({ userToken: await access.userToken({ rejected: token }) });
}
