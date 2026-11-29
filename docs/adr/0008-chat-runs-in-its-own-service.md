# Chat runs in its own service

Q&A runs in its own process, the chat service (`src/chat/server.ts`, port 3002), started from
api-service's codebase like the API and the worker, and not in the API process. The web-app
rewrites `/api/orgs/:orgId/repos/:repoId/chat/*` to it and every other `/api/*` to the API, so
browsers still see one origin (ADR 0007). We chose this because an answer needs what the
internet-facing API process should not hold: the Platform Key, which pays for answers about public
repositories, and checkouts, cloned on demand into the repo cache with the GitHub App's
installation tokens. So the API holds no Platform Key and clones nothing, and a long answer or a
clone takes its memory and CPU from the chat service, under that service's own limits. The chat
service holds the Platform Key, `MASTER_KEY` (to decrypt an Organization's own key inside the answer
that uses it), the repo cache, the GitHub App's private key and `BETTER_AUTH_SECRET` (to read the
session cookie), but no OAuth App secret: it signs no one in, serves no `/api/auth/*` and never
refreshes a GitHub sign-in token.

## Consequences

- One more process and one more compose service: `chat` runs the api-service image with the
  worker's limits and the `repo-cache` volume, and publishes no port. Development runs four
  terminals.
- A stop waits for the answers in flight: on SIGTERM (or SIGINT) the chat service stops accepting
  requests, lets each open answer finish within `CHAT_ANSWER_TIMEOUT_SECONDS` (180 s by default,
  at most 600), then closes its database pool; a second signal exits at once. Compose's `chat`
  has `stop_grace_period: 210s`, so raising the answer budget past about 200 s needs a longer
  grace period, or Docker's SIGKILL cuts answers in flight, which are then not stored.
- In compose the split holds through overrides: the api-service containers share one `env_file`,
  the whole `.env`, and a service's `environment` overrides it, so `api` sets
  `PLATFORM_LLM_API_KEY` and `BEDROCK_API_KEY` to `""` (the API reads no model key) and `chat`
  sets `GITHUB_CLIENT_SECRET` to `""`. CI's `images` job checks the three without printing a
  value. `worker` and `migrate` still load the whole `.env`, and the processes run by hand share
  one `.env` (development only).
- One more internal URL fixed at `next build`: the web image is built for `API_INTERNAL_URL` and
  `CHAT_INTERNAL_URL`, and the chat rewrite must stay ahead of the `/api/*` one.
- The repo cache is shared with the worker: both clone into the same root under the same
  cross-process locks, and both run the idle sweep. An answer can read a checkout the worker's
  eviction sees, which is why an answer's time limit stays below the cache's minimum idle time.
- Session reading is duplicated: the chat service reads Better Auth's sessions through a
  session-only instance (`createSessionReader`) with the API's secret and base URL, so a Better
  Auth upgrade must keep the two readers in step.
- The membership check is shared, not copied: `orgContext` lives in `src/auth` (ADR 0006), and both
  services mount it behind the same CSRF rule, so a 401 or a 403 means the same in both.
- Reversing this means mounting the chat routes in the API process: giving it the Platform Key and
  the repo cache (the volume, the clones and the idle sweep), reading sessions with its own Better
  Auth instance, and dropping the chat rewrite and its build argument. The routes and `src/qa`
  would not change.
