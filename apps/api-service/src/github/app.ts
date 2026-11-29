import { App, Octokit } from "octokit";
import type { GithubAppConfig } from "../config.js";
import {
  GithubInstallationUnavailableError,
  GithubUserTokenRejectedError,
  type GithubClient,
  type GithubReader,
  type GithubRepoMetadata,
} from "./client.js";

/** The URL that starts a GitHub App installation, carrying the org in `state`. */
export function buildInstallUrl(slug: string, orgId: string): string {
  const url = new URL(`https://github.com/apps/${slug}/installations/new`);
  url.searchParams.set("state", orgId);
  return url.toString();
}

function toMetadata(data: {
  id: number;
  full_name: string;
  private: boolean;
  default_branch: string;
  size: number;
  clone_url: string;
  description: string | null;
  language: string | null;
  stargazers_count: number;
}): GithubRepoMetadata {
  return {
    githubId: String(data.id),
    fullName: data.full_name,
    visibility: data.private ? "private" : "public",
    defaultBranch: data.default_branch,
    sizeKb: data.size,
    cloneUrl: data.clone_url,
    description: data.description?.trim() || null,
    language: data.language ?? null,
    stars: data.stargazers_count,
  };
}

/**
 * Resolves to null where GitHub answers 404. GitHub uses 404 alike for
 * something that does not exist and for something this caller may not see,
 * so both mean "not visible from here" — which GithubClient expresses as null.
 * Octokit throws on every non-2xx status, so without this a 404 escapes as an
 * error.
 */
async function nullIfNotFound<T>(request: Promise<T>): Promise<T | null> {
  try {
    return await request;
  } catch (error) {
    if (statusOf(error) === 404) return null;
    throw error;
  }
}

/** The HTTP status GitHub answered with, as Octokit's RequestError carries it, if any. */
function statusOf(error: unknown): number | undefined {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : undefined;
}

async function getRepoOrNull(
  octokit: Octokit,
  owner: string,
  repo: string,
): Promise<GithubRepoMetadata | null> {
  const response = await nullIfNotFound(octokit.rest.repos.get({ owner, repo }));
  return response ? toMetadata(response.data) : null;
}

export interface GithubClientOptions {
  /**
   * Replaces the HTTP transport. Production leaves it unset; tests pass a
   * fetch that answers exactly as GitHub does, so this real client — which a
   * fake GithubClient bypasses entirely — runs under test too.
   */
  fetch?: typeof globalThis.fetch;
}

export function createGithubClient(
  appConfig: GithubAppConfig,
  options: GithubClientOptions = {},
): GithubClient {
  // Every request — as the user, as the App, or as an installation — is made
  // by this one Octokit class, so the transport is swapped in a single place.
  const GithubOctokit = Octokit.defaults({
    request: options.fetch ? { fetch: options.fetch } : {},
  });
  const app = new App({
    appId: appConfig.appId,
    privateKey: appConfig.privateKey,
    Octokit: GithubOctokit,
  });

  /**
   * Runs `request` as the signed-in user (their OAuth token), or unauthenticated without one. A
   * token GitHub no longer accepts is a 401 on every request: it becomes
   * GithubUserTokenRejectedError, and Octokit's own error is not passed on, since only the user
   * can act on this one.
   */
  async function asUser<T>(
    accessToken: string | null,
    request: (octokit: Octokit) => Promise<T>,
  ): Promise<T> {
    try {
      return await request(new GithubOctokit(accessToken ? { auth: accessToken } : {}));
    } catch (error) {
      if (accessToken && statusOf(error) === 401) {
        throw new GithubUserTokenRejectedError(
          "GitHub refused the signed-in user's token (401 Bad credentials).",
        );
      }
      throw error;
    }
  }

  /** A token of the installation, minted with the App's key; the App's auth caches it. */
  async function mintToken(installationId: string): Promise<string> {
    const { token } = (await app.octokit.auth({
      type: "installation",
      installationId: Number(installationId),
    })) as { token: string };
    return token;
  }

  /**
   * Runs `request` with a token of the installation. The token is minted before the request,
   * so GitHub's refusal to mint one is GithubInstallationUnavailableError: an installation
   * Octokit (`app.getInstallationOctokit`) mints at its first request, where nullIfNotFound
   * would take a 404 for the installation as a 404 for the repository. A 401 to the minted
   * token is the same error. Neither names the token.
   */
  async function asInstallation<T>(
    installationId: string,
    request: (octokit: Octokit) => Promise<T>,
  ): Promise<T> {
    let token: string;
    try {
      token = await mintToken(installationId);
    } catch (error) {
      throw new GithubInstallationUnavailableError(
        `GitHub minted no token for installation ${installationId} ` +
          `(${statusOf(error) ?? "no answer"}).`,
      );
    }
    try {
      return await request(new GithubOctokit({ auth: token }));
    } catch (error) {
      if (statusOf(error) === 401) {
        throw new GithubInstallationUnavailableError(
          `GitHub refused the token of installation ${installationId} (401 Bad credentials).`,
        );
      }
      throw error;
    }
  }

  function asReader<T>(reader: GithubReader, request: (octokit: Octokit) => Promise<T>) {
    return "installationId" in reader
      ? asInstallation(reader.installationId, request)
      : asUser(reader.userToken, request);
  }

  return {
    getRepo(reader, owner, repo) {
      return asReader(reader, (octokit) => getRepoOrNull(octokit, owner, repo));
    },

    getUserByLogin(reader, login) {
      return asReader(reader, async (octokit) => {
        const response = await nullIfNotFound(
          octokit.rest.users.getByUsername({ username: login }),
        );
        if (!response) return null;
        const { id, login: spelled, type } = response.data;
        return { githubId: String(id), login: spelled, type };
      });
    },

    async getRepoAsInstallation(installationId, owner, repo) {
      return getRepoOrNull(await app.getInstallationOctokit(Number(installationId)), owner, repo);
    },

    async getInstallationAccount(installationId) {
      const response = await nullIfNotFound(
        app.octokit.rest.apps.getInstallation({ installation_id: Number(installationId) }),
      );
      const account = response?.data.account as { login?: string } | null | undefined;
      return account?.login ? { login: account.login } : null;
    },

    mintInstallationToken(installationId) {
      return mintToken(installationId);
    },
  };
}
