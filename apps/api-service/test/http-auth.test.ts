import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { createAuth } from "../src/auth/auth.js";
import { parseApiConfig } from "../src/config.js";
import { createDb, type Db } from "../src/db/client.js";
import { TEST_URL } from "./helpers/test-db.js";

let db: Db;
let close: () => Promise<void>;
let app: ReturnType<typeof createApp>;

beforeAll(() => {
  // Better Auth writes real rows (a PKCE `verification` record for the social
  // sign-in below), so this must hit the test database. The config's
  // databaseUrl is the app database, which is a different database in CI.
  ({ db, close } = createDb(TEST_URL));
  app = createApp({ auth: createAuth({ db, auth: parseApiConfig(process.env).auth }), db });
});

afterAll(async () => {
  await close();
});

describe("mounted auth routes", () => {
  it("returns no session when no cookie is present", async () => {
    const res = await app.request("/api/auth/get-session");
    expect(res.status).toBe(200);
    expect(await res.json()).toBeNull();
  });

  it("produces a github authorize url without contacting github", async () => {
    const res = await app.request("/api/auth/sign-in/social", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "github", callbackURL: "/" }),
    });
    expect(res.status).toBeLessThan(500);
    const body = (await res.json()) as { url?: string };
    expect(body.url).toContain("github.com/login/oauth/authorize");
  });

  it("accepts a cookie-carrying post from the public origin only, as the rewrite delivers it", async () => {
    // The web-app proxies /api/* to this process's own port, so the request
    // URL is http://localhost:3001 while the browser's Origin is the public
    // origin. Better Auth, not hono/csrf, guards these routes: it checks the
    // Origin of every write that carries a cookie against trustedOrigins.
    const signOut = (origin: string) =>
      app.request("http://localhost:3001/api/auth/sign-out", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: "better-auth.session_token=not-a-session",
          origin,
        },
        body: "{}",
      });
    for (const origin of ["https://evil.example", "http://localhost:3001"]) {
      const refused = await signOut(origin);
      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject({ code: "INVALID_ORIGIN" });
    }
    expect((await signOut("http://localhost:3000")).status).toBe(200);
  });
});
