import { generateKeyPairSync } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createGithubClient } from "../src/github/app.js";
import {
  GithubInstallationUnavailableError,
  GithubUserTokenRejectedError,
  type GithubClient,
} from "../src/github/client.js";

/**
 * Drives the real Octokit-backed client — not a fake — against the responses
 * GitHub actually sends, served from a stand-in fetch. A fake GithubClient
 * replaces this code entirely, so a bug inside it (such as letting GitHub's
 * 404 escape as an error instead of returning null) is only visible here.
 */

// App-level calls are authenticated with a JWT signed by the App's private
// key, so this needs a real RSA key, in PKCS#1 — the format GitHub issues.
const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

const USER_TOKEN = "gho_user";
/** A login token GitHub no longer accepts: expired (8 hours after issue) or revoked. */
const DEAD_USER_TOKEN = "gho_dead";
const INSTALLATION_TOKEN = "ghs_installation";
/** The token GitHub mints for installation 43, which it then refuses (401), as a revoked one. */
const DEAD_INSTALLATION_TOKEN = "ghs_dead";

/** A repository as GitHub's REST API returns it: description and language may be null. */
const repoJson = (
  id: number,
  fullName: string,
  isPrivate: boolean,
  about: { description: string | null; language: string | null; stargazers_count: number } = {
    description: null,
    language: null,
    stargazers_count: 0,
  },
) => ({
  id,
  full_name: fullName,
  private: isPrivate,
  default_branch: "main",
  size: 500,
  clone_url: `https://github.com/${fullName}.git`,
  ...about,
});

/** The Authorization header of every GET the stand-in answered, in order. */
const readsWith: string[] = [];

/**
 * GitHub's behaviour, as documented and as observed:
 *  - an installation id the App does not own is a 404, and so is minting a token for it;
 *  - any installation token and any user token read public repositories and public
 *    accounts, granted or not (REST reference, "Get a repository" and "Get a user": both
 *    work with installation access tokens, and "can be used without authentication ... if
 *    only public resources are requested");
 *  - a repository the caller cannot see is a 404, exactly like one that does
 *    not exist (a private repository answers 404 to a caller without access);
 *  - a login token without repo scope therefore sees public repositories only;
 *  - an installation token sees the repositories it was granted;
 *  - a token GitHub no longer accepts is a 401 "Bad credentials" on every
 *    request, a public repository included (a login token can expire eight
 *    hours after sign-in).
 */
const githubFetch: typeof fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const path = url.pathname.toLowerCase();
  const method = (init?.method ?? "GET").toUpperCase();
  const auth = new Headers(init?.headers).get("authorization") ?? "";
  const asInstallation = auth === `token ${INSTALLATION_TOKEN}`;

  const json = (status: number, body: unknown) => {
    const response = new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
    // A real fetch response always carries the URL it answered, and Octokit
    // copies it onto every response it returns; a constructed Response's url
    // is empty.
    Object.defineProperty(response, "url", { value: url.href });
    return response;
  };
  const notFound = () => json(404, { message: "Not Found", status: "404" });

  if (method === "GET") readsWith.push(auth);
  if (auth === `token ${DEAD_USER_TOKEN}` || auth === `token ${DEAD_INSTALLATION_TOKEN}`) {
    return Promise.resolve(
      json(401, {
        message: "Bad credentials",
        documentation_url: "https://docs.github.com/rest",
        status: "401",
      }),
    );
  }

  const route = `${method} ${path}`;
  if (route === "GET /app/installations/42") {
    return Promise.resolve(json(200, { id: 42, account: { login: "acme-inc" } }));
  }
  if (route === "POST /app/installations/42/access_tokens") {
    return Promise.resolve(
      json(201, { token: INSTALLATION_TOKEN, expires_at: "2099-01-01T00:00:00Z" }),
    );
  }
  if (route === "POST /app/installations/43/access_tokens") {
    return Promise.resolve(
      json(201, { token: DEAD_INSTALLATION_TOKEN, expires_at: "2099-01-01T00:00:00Z" }),
    );
  }
  if (route === "GET /repos/octocat/hello-world") {
    return Promise.resolve(
      json(
        200,
        repoJson(1, "octocat/Hello-World", false, {
          description: "My first repository on GitHub!",
          language: null,
          stargazers_count: 3_100,
        }),
      ),
    );
  }
  if (route === "GET /repos/octocat/spoon-knife") {
    // A description cleared on GitHub can come back as an empty string rather than null.
    return Promise.resolve(
      json(
        200,
        repoJson(3, "octocat/Spoon-Knife", false, {
          description: "",
          language: "HTML",
          stargazers_count: 12_900,
        }),
      ),
    );
  }
  // A username, matched ignoring case (the path is lowercased above), answered with GitHub's
  // own spelling.
  if (route === "GET /users/octocat") {
    return Promise.resolve(json(200, { id: 583231, login: "octocat", type: "User" }));
  }
  if (route === "GET /users/github") {
    return Promise.resolve(json(200, { id: 9919, login: "github", type: "Organization" }));
  }
  if (route === "GET /repos/acme/secret" && asInstallation) {
    return Promise.resolve(json(200, repoJson(2, "acme/secret", true)));
  }
  return Promise.resolve(notFound());
};

const client = createGithubClient({ appId: "123456", privateKey }, { fetch: githubFetch });

describe("createGithubClient, against GitHub's actual responses", () => {
  it("returns the account an installation belongs to", async () => {
    expect(await client.getInstallationAccount("42")).toEqual({ login: "acme-inc" });
  });

  it("returns null for an installation GitHub does not know", async () => {
    expect(await client.getInstallationAccount("999999999")).toBeNull();
  });

  it("reads a public repo with a login token", async () => {
    expect(await client.getRepo({ userToken: USER_TOKEN }, "octocat", "Hello-World")).toEqual({
      githubId: "1",
      fullName: "octocat/Hello-World",
      visibility: "public",
      defaultBranch: "main",
      sizeKb: 500,
      cloneUrl: "https://github.com/octocat/Hello-World.git",
      description: "My first repository on GitHub!",
      language: null,
      stars: 3_100,
    });
  });

  it("reads a blank description as none, and keeps the language and the stars", async () => {
    expect(await client.getRepo({ userToken: USER_TOKEN }, "octocat", "Spoon-Knife")).toMatchObject(
      {
        description: null,
        language: "HTML",
        stars: 12_900,
      },
    );
  });

  it("returns null, not an error, for a private repo read with a login token", async () => {
    expect(await client.getRepo({ userToken: USER_TOKEN }, "acme", "secret")).toBeNull();
  });

  it("throws GithubUserTokenRejectedError, naming no token, when GitHub refuses the login token", async () => {
    const failure = await client
      .getRepo({ userToken: DEAD_USER_TOKEN }, "octocat", "Hello-World")
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(GithubUserTokenRejectedError);
    expect(String(failure)).not.toContain(DEAD_USER_TOKEN);
    expect(JSON.stringify(failure)).not.toContain(DEAD_USER_TOKEN);
  });

  it("finds a GitHub account by its username, ignoring case, with GitHub's spelling", async () => {
    expect(await client.getUserByLogin({ userToken: USER_TOKEN }, "OctoCat")).toEqual({
      githubId: "583231",
      login: "octocat",
      type: "User",
    });
    expect(await client.getUserByLogin({ userToken: USER_TOKEN }, "github")).toEqual({
      githubId: "9919",
      login: "github",
      type: "Organization",
    });
  });

  it("returns null, not an error, for a username no account has", async () => {
    expect(await client.getUserByLogin({ userToken: USER_TOKEN }, "nobody-at-all")).toBeNull();
  });

  it("throws GithubUserTokenRejectedError when GitHub refuses the token a lookup is read with", async () => {
    await expect(
      client.getUserByLogin({ userToken: DEAD_USER_TOKEN }, "octocat"),
    ).rejects.toBeInstanceOf(GithubUserTokenRejectedError);
  });

  it("reads a public repo it was not granted with an installation token", async () => {
    readsWith.length = 0;

    expect(await client.getRepo({ installationId: "42" }, "octocat", "Hello-World")).toMatchObject({
      githubId: "1",
      fullName: "octocat/Hello-World",
      visibility: "public",
      stars: 3_100,
    });
    expect(readsWith).toEqual([`token ${INSTALLATION_TOKEN}`]);
  });

  it("reads, with an installation token, a private repo that installation was granted", async () => {
    expect(await client.getRepo({ installationId: "42" }, "acme", "secret")).toMatchObject({
      fullName: "acme/secret",
      visibility: "private",
    });
  });

  it("returns null with an installation token for a repo it cannot see", async () => {
    expect(await client.getRepo({ installationId: "42" }, "acme", "ungranted")).toBeNull();
  });

  it("finds a GitHub account by its username with an installation token", async () => {
    readsWith.length = 0;

    expect(await client.getUserByLogin({ installationId: "42" }, "OctoCat")).toEqual({
      githubId: "583231",
      login: "octocat",
      type: "User",
    });
    expect(readsWith).toEqual([`token ${INSTALLATION_TOKEN}`]);
  });

  // A read through an installation that GitHub mints no token for must not look like a
  // repository that does not exist: the caller reads another way instead.
  it("throws GithubInstallationUnavailableError, not null, when GitHub mints no token for the installation", async () => {
    readsWith.length = 0;

    const failure = await client
      .getRepo({ installationId: "999999999" }, "octocat", "Hello-World")
      .catch((error: unknown) => error);
    const lookup = await client
      .getUserByLogin({ installationId: "999999999" }, "octocat")
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(GithubInstallationUnavailableError);
    expect(String(failure)).toContain("999999999");
    expect(String(failure)).toContain("404");
    expect(lookup).toBeInstanceOf(GithubInstallationUnavailableError);
    expect(readsWith).toEqual([]);
  });

  it("throws GithubInstallationUnavailableError, naming no token, when GitHub refuses the installation's token", async () => {
    const failure = await client
      .getRepo({ installationId: "43" }, "octocat", "Hello-World")
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(GithubInstallationUnavailableError);
    expect(String(failure)).toContain("401");
    expect(String(failure)).not.toContain(DEAD_INSTALLATION_TOKEN);
    expect(JSON.stringify(failure)).not.toContain(DEAD_INSTALLATION_TOKEN);
  });

  it("reads a private repo through an installation that was granted it", async () => {
    expect(await client.getRepoAsInstallation("42", "acme", "secret")).toMatchObject({
      fullName: "acme/secret",
      visibility: "private",
    });
  });

  it("returns null through an installation that was not granted the repo", async () => {
    expect(await client.getRepoAsInstallation("42", "acme", "ungranted")).toBeNull();
  });

  it("mints an installation token", async () => {
    expect(await client.mintInstallationToken("42")).toBe(INSTALLATION_TOKEN);
  });

  // An App uninstalled from a GitHub account leaves its installation id in
  // github_installations. Preflight relies on these two answers to read that
  // as lost access, which the Organization can fix, not as a transient error.
  it("returns null, not an error, through an installation GitHub no longer knows", async () => {
    expect(await client.getRepoAsInstallation("999999999", "acme", "secret")).toBeNull();
  });

  it("fails with GitHub's 404 when minting a token for an installation it no longer knows", async () => {
    await expect(client.mintInstallationToken("999999999")).rejects.toMatchObject({
      status: 404,
    });
  });
});

/**
 * GitHub answers a renamed repository's old name with a 301 to
 * /repositories/<id>, and keeps doing so until a new repository takes the name
 * (its REST docs: "follow redirects"). A caller that cannot see the repository
 * gets the usual 404 instead. Refresh relies on the client following that
 * redirect to notice a rename, and on the installation's token surviving it.
 * Following a redirect is fetch's job, so this runs the real fetch against a
 * local server that answers as GitHub does; only the origin differs, and the
 * Location points back at the server, as GitHub's points at api.github.com.
 */
describe("createGithubClient, following a renamed repository", () => {
  let server: Server;
  let origin = "";
  let renamed: GithubClient;

  beforeAll(async () => {
    server = createServer((req, res) => {
      req.resume();
      const send = (status: number, body: unknown, headers: Record<string, string> = {}) => {
        res.writeHead(status, { "content-type": "application/json; charset=utf-8", ...headers });
        res.end(JSON.stringify(body));
      };
      const moved = (id: number) => {
        const url = `${origin}/repositories/${id}`;
        send(
          301,
          {
            message: "Moved Permanently",
            url,
            documentation_url:
              "https://docs.github.com/rest/guides/best-practices-for-using-the-rest-api#follow-redirects",
          },
          { location: url },
        );
      };
      const notFound = () => send(404, { message: "Not Found", status: "404" });
      const asInstallation = req.headers.authorization === `token ${INSTALLATION_TOKEN}`;

      switch (`${req.method} ${(req.url ?? "").toLowerCase()}`) {
        case "POST /app/installations/42/access_tokens":
          return send(201, { token: INSTALLATION_TOKEN, expires_at: "2099-01-01T00:00:00Z" });
        case "GET /repos/acme/before-rename":
          return moved(7);
        case "GET /repositories/7":
          return send(200, repoJson(7, "acme/after-rename", false));
        case "GET /repos/acme/private-before":
          return asInstallation ? moved(8) : notFound();
        case "GET /repositories/8":
          return asInstallation ? send(200, repoJson(8, "acme/private-after", true)) : notFound();
        default:
          return notFound();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    renamed = createGithubClient(
      { appId: "123456", privateKey },
      {
        fetch: (input, init) => {
          if (typeof input !== "string" && !(input instanceof URL)) {
            throw new Error("Octokit requests a URL string");
          }
          return globalThis.fetch(String(input).replace("https://api.github.com", origin), init);
        },
      },
    );
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });

  it("follows the redirect from a public repository's old name", async () => {
    expect(await renamed.getRepo({ userToken: USER_TOKEN }, "acme", "before-rename")).toMatchObject(
      {
        githubId: "7",
        fullName: "acme/after-rename",
        visibility: "public",
      },
    );
  });

  it("follows it through an installation, whose token reaches the new location", async () => {
    expect(await renamed.getRepoAsInstallation("42", "acme", "private-before")).toMatchObject({
      githubId: "8",
      fullName: "acme/private-after",
      visibility: "private",
    });
  });

  it("returns null when the caller cannot see the renamed private repository", async () => {
    expect(await renamed.getRepo({ userToken: USER_TOKEN }, "acme", "private-before")).toBeNull();
  });
});
