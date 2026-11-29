# The web-app and api-service share one origin

The browser reaches api-service only through the web-app. Next.js serves the public origin
(`BETTER_AUTH_URL`, `http://localhost:3000` in development) and rewrites `/api/*` to api-service
on its own port (3001); Server Components call api-service directly at `API_INTERNAL_URL` and
forward the request's cookie. We chose this over a separate API origin with CORS because Better
Auth's session cookie then stays host-only and `SameSite=Lax` on a single origin, the GitHub OAuth
callback and the GitHub App's Setup URL keep pointing at the public origin, and production never
needs a cookie shared across subdomains or `SameSite=None`. The web-app holds no business logic
and no database credentials: it renders what the one service that decides returns.

## Consequences

- There is no CORS configuration, and Better Auth trusts exactly the public origin. The browser's
  preflight stops cross-origin JSON requests; `hono/csrf` refuses form-type requests to
  `/api/orgs/*` whose `Origin` (or `Sec-Fetch-Site`) is not the public origin, and every web-app
  write sends `content-type: application/json`.
- Rewrite destinations are fixed when the web-app is built, so a web image is built for one API
  address (`API_INTERNAL_URL` as a build argument). Amended once chat existed: and for one chat address
  (`CHAT_INTERNAL_URL`). Chat runs in its own service (ADR 0008), and the web-app rewrites
  `/api/orgs/:orgId/repos/:repoId/chat/*` to it, ahead of the `/api/*` rewrite to the API. The
  browser still sees one origin, and the chat service checks the same session cookie, CSRF rule
  and membership.
- Every browser call to the API takes one more hop, through Next's proxy. Chat streams
  through the same proxy, which must not buffer it. Amended once chat existed: it does not. An answer
  carries `Cache-Control: no-cache, no-transform`, so Next's response compression, which would
  hold it back, skips it, and `X-Accel-Buffering: no` for any proxy in front. Next 16.4.5
  proxies a rewrite through httpxy, and `experimental.proxyTimeout` (60 s) becomes httpxy's
  `proxyTimeout`, an idle timeout on the proxied socket (`setTimeout` on the proxied request), not
  a cap on the response; an answer keeps sending bytes, an SSE keep-alive comment after 15 s
  without a chunk. CI checks both on a real `next start`
  (`apps/web-app/scripts/stream-proxy-check.mjs`).
- Serving the web-app and the API from different origins later needs CORS with credentials,
  `trustedOrigins` for the web origin and a cross-subdomain cookie: a reversal of this decision,
  not a configuration change.
