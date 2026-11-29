import type { Auth } from "../../src/auth/auth.js";
import { ACCESS_TOKEN_SECONDS, OAUTH_APP, REFRESH_TOKEN_SECONDS } from "./github-oauth.js";

/** The GitHub user a sign-in authorizes, as GitHub's REST API describes them. */
export interface GithubUser {
  id: number;
  login: string;
  name: string;
  email: string;
}

export const OCTOCAT: GithubUser = {
  id: 4242,
  login: "octocat",
  name: "The Octocat",
  email: "octocat@example.test",
};

export interface GithubSignInStandIn {
  /** Answers as GitHub does for a web sign-in; any other request is a test bug and throws. */
  fetch: typeof globalThis.fetch;
  /** What GitHub's authorize page hands the browser once the user approves: a one-time code. */
  approve(): string;
}

/**
 * GitHub's side of a web sign-in, as its docs describe it ("Authorizing OAuth apps"): the
 * authorize page redirects the browser back with a one-time `code`; POST
 * https://github.com/login/oauth/access_token exchanges it, with the login App's
 * credentials, for a user access token, and refuses anything else in a 200 whose body
 * carries `error` (as in ./github-oauth.ts); https://api.github.com/user and /user/emails
 * answer for that token, and 401 without it. When a test fails, fix the code, never this
 * stand-in, unless it misrepresents GitHub.
 */
export function createGithubSignInStandIn(
  user: GithubUser = OCTOCAT,
  app = OAUTH_APP,
): GithubSignInStandIn {
  let issued = 0;
  const codes = new Set<string>();
  const tokens = new Set<string>();

  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json; charset=utf-8" },
    });

  const exchange = (form: Record<string, string>) => {
    if (form.client_id !== app.clientId || form.client_secret !== app.clientSecret) {
      return json(200, {
        error: "incorrect_client_credentials",
        error_description: "The client_id and/or client_secret passed are incorrect.",
      });
    }
    if (form.code === undefined || !codes.delete(form.code)) {
      return json(200, {
        error: "bad_verification_code",
        error_description: "The code passed is incorrect or expired.",
      });
    }
    issued += 1;
    const accessToken = `ghu_signin_${issued}`;
    tokens.add(accessToken);
    return json(200, {
      access_token: accessToken,
      expires_in: ACCESS_TOKEN_SECONDS,
      refresh_token: `ghr_signin_${issued}`,
      refresh_token_expires_in: REFRESH_TOKEN_SECONDS,
      scope: "",
      token_type: "bearer",
    });
  };

  return {
    approve: () => {
      issued += 1;
      const code = `gh_code_${issued}`;
      codes.add(code);
      return code;
    },
    fetch: (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "https://github.com/login/oauth/access_token" && method === "POST") {
        const body = init?.body;
        const form = Object.fromEntries(
          new URLSearchParams(
            typeof body === "string" || body instanceof URLSearchParams ? body : "",
          ),
        );
        return Promise.resolve(exchange(form));
      }
      const bearer = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "");
      const signedIn = bearer !== undefined && tokens.has(bearer);
      if (url === "https://api.github.com/user" || url === "https://api.github.com/user/emails") {
        if (!signedIn) return Promise.resolve(json(401, { message: "Bad credentials" }));
        return Promise.resolve(
          url.endsWith("/emails")
            ? json(200, [{ email: user.email, primary: true, verified: true, visibility: null }])
            : json(200, {
                id: user.id,
                login: user.login,
                name: user.name,
                email: null,
                avatar_url: `https://avatars.githubusercontent.com/u/${user.id}?v=4`,
              }),
        );
      }
      throw new Error(`unexpected request to ${method} ${url}: only GitHub's sign-in is stood in`);
    },
  };
}

/** The `name=value` pairs a response sets, as a browser sends them back in its Cookie header. */
function cookiesSetBy(response: Response): string[] {
  return response.headers.getSetCookie().map((cookie) => cookie.split(";")[0] ?? "");
}

/**
 * Signs a GitHub user in through Better Auth's own routes, as a browser does: POST
 * /api/auth/sign-in/social from the public origin, GitHub's authorize page (the stand-in
 * approves at once), then GitHub's redirect to /api/auth/callback/github with the code,
 * the state and the state cookie. Returns the session cookie the callback set, as a
 * Cookie header. Better Auth reads `globalThis.fetch` when it calls GitHub, so the
 * stand-in replaces it for the callback alone.
 */
export async function signInWithGithub(
  auth: Auth,
  baseUrl: string,
  github: GithubSignInStandIn = createGithubSignInStandIn(),
): Promise<string> {
  const origin = new URL(baseUrl).origin;
  const started = await auth.handler(
    new Request(`${origin}/api/auth/sign-in/social`, {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({ provider: "github", callbackURL: "/" }),
    }),
  );
  if (started.status !== 200) throw new Error(`sign-in answered ${started.status}`);
  const { url } = (await started.json()) as { url: string };
  const state = new URL(url).searchParams.get("state") ?? "";

  const realFetch = globalThis.fetch;
  globalThis.fetch = github.fetch;
  let callback: Response;
  try {
    const query = new URLSearchParams({ code: github.approve(), state });
    callback = await auth.handler(
      new Request(`${origin}/api/auth/callback/github?${query.toString()}`, {
        headers: { cookie: cookiesSetBy(started).join("; ") },
      }),
    );
  } finally {
    globalThis.fetch = realFetch;
  }
  if (callback.status !== 302 || callback.headers.get("location") !== "/") {
    throw new Error(
      `the callback answered ${callback.status} to ${callback.headers.get("location")}`,
    );
  }
  const session = cookiesSetBy(callback).find((cookie) => /\.session_token=./.test(cookie));
  if (session === undefined) throw new Error("the callback set no session cookie");
  return session;
}
