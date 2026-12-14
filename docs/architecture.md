# Architecture

This page explains how Clavis is built: the processes, what happens when a wiki is generated and
when a question is answered, how Organizations are kept apart, and the decisions behind it. The
words in capitals (Generation, Organization, Wiki Revision) are defined in
[CONTEXT.md](../CONTEXT.md). Every route and setting is in [development.md](development.md).

## The services

Clavis is one TypeScript monorepo that runs as four processes, plus Postgres and Temporal.

| Process          | Code                               | What it does                                                                                                                       |
| ---------------- | ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| **web-app**      | `apps/web-app` (Next.js 16)        | Renders every page. Holds no business logic and no database access: it shows what the API returns, parsed with shared zod schemas. |
| **api**          | `apps/api-service/src/http` (Hono) | Sign-in (Better Auth, GitHub), Organizations, the Workspace, wikis, the public listing. Starts Generations in Temporal.            |
| **worker**       | `apps/api-service/src/temporal`    | Runs Generations: clones, plans, writes pages with the model, validates, publishes.                                                |
| **chat service** | `apps/api-service/src/chat`        | Answers questions, streaming each answer to the browser.                                                                           |
| Postgres 17      | `apps/api-service/drizzle`         | Everything that is stored, with row-level security on every Organization's table.                                                  |
| Temporal         | compose's `temporal` service       | Keeps each Generation's progress, so a crash resumes it instead of losing it.                                                      |

The worker and the chat service share a **repo cache**: git checkouts, one folder per repository
and commit, which the agents read.

**One origin.** Browsers only ever talk to the web-app, on one address. The web-app forwards
`/api/*` to the API and a repository's chat routes to the chat service. So the session cookie never
leaves one host, there is no CORS, and the GitHub callbacks point at one place
([ADR 0007](adr/0007-web-app-and-api-share-one-origin.md)).

**Each process holds only its own secrets.** The API holds no model key and never clones. The
chat service holds a model key and the GitHub App's key, but not the sign-in App's secret
([ADR 0008](adr/0008-chat-runs-in-its-own-service.md)). Each process parses only the variables it
reads, and compose blanks the model keys in the API's container and the sign-in secret in the chat
service's.

## How a Generation flows

A Generation turns one repository at one commit into a Wiki Revision. Adding a repository starts
one, and so does Refresh, whether a member asks or the scheduled refresh does.

1. **The API checks and starts.** It reads the repository's metadata from GitHub, checks its size,
   and starts the Temporal workflow `generateWiki`. Only one runs per Organization and repository;
   a second request waits in a queue and joins the next run.
2. **Preflight** resolves the default branch's head commit and whether the repository is public,
   picks the key that pays, and checks the daily limits. If a published revision already exists
   for this commit and Generator Version (the prompts' version plus the model), the run stops
   there: a free cache hit.
3. **Acquire source** fetches exactly that commit into the repo cache, symlinks turned into plain
   text and submodules skipped, then checks the file count and size.
4. **Outline** gives the model an inventory of the checkout and asks for the pages: always an
   Overview and an Architecture page, plus topic pages, more of them for a bigger codebase.
5. **Pages.** One agent per topic page, four at a time. Each agent has read-only tools,
   `read_file`, `grep`, `glob` and `list_dir`, and a budget of model calls and prompt tokens.
   Whatever lines it reads become the page's Citations. Then the Overview and the Architecture page
   are written from the finished topic pages. Mermaid diagrams are parsed headlessly; the model
   repairs a broken one at most twice, then it is removed.
6. **Artifacts:** `llms.txt` (an index of the pages) and `llms-full.txt` (every page in one file),
   for coding agents.
7. **Publish** validates the revision without a model: every Citation names a real file and line
   range, no page is empty, every internal link resolves. Then one transaction marks it published
   and moves the repository's pointer to it.
8. **Notify** the members who asked.

Each step is a Temporal Activity with its own retries. A failure the Organization can fix (no key,
a rejected key, a limit reached, a repository too large) ends the run at once with a message that
says what to do. A failed run never moves the pointer, so the last good wiki keeps being served.

## How an answer flows

A member asks in a **Chat Session**, which is pinned to the Wiki Revision the repository served
when the session started. A later Refresh does not change what the session answers from.

1. **The chat service checks** the session, the member, the question budget and, for a new
   session, that the repository is still visible to the Organization.
2. **It prepares the checkout** of the pinned commit, waiting up to 30 seconds. If the clone is not
   ready, the answer comes from the wiki alone and says so; the clone carries on for the next
   question.
3. **The agent starts** from the wiki's `llms.txt`, its Overview and its list of pages, plus the
   session's earlier exchanges.
4. **It reads.** It has `read_wiki_page` and the same four code tools as the page agents. It must
   call a tool at every step, and each read is streamed to the browser as a step ("Reading
   src/router.ts…").
5. **It answers by calling the `answer` tool,** with the answer's Markdown and the code ranges and
   wiki pages it rests on. The Markdown streams to the browser as the model writes it. The chat
   service then keeps only the sources the agent really read
   ([ADR 0009](adr/0009-chat-answers-arrive-through-a-final-tool.md)).
6. **It stores the answer** with its outcome (answered, stopped, cut short or failed), its
   sources, its model and its token usage, which the dollar limits read.

Every answer has budgets: model calls, prompt tokens, bytes read and seconds. When the calls or
the prompt tokens run out, the next step must answer from what was read.

## The scheduled refresh

A Temporal Schedule, `scheduled-refresh`, starts the workflow `dispatchRefresh` every hour. A tick
still running when the next is due makes that one skip, and a tick missed while Temporal was down
is caught up only within a minute. The worker creates the Schedule, or brings it to its build's
definition, each time it starts, then starts one tick.

1. **Visibility.** Each public wiki's repository is read anonymously once a day, four at a time. One
   that now refuses an anonymous read is recorded private and its public wiki is quarantined, as
   preflight would; one that git cannot reach is left alone.
2. **Due items.** Up to 25 schedules due now, most overdue relative to their interval first: the
   public wikis' from `repos`, every 7 days, and the private schedules' from their Workspace
   entries, which one SQL function reads across Organizations
   ([ADR 0014](adr/0014-the-dispatcher-reads-due-schedules-across-organizations.md)).
3. **The head.** Each item's default-branch head is read, a public one anonymously, a private one
   as its Organization's own run would. A head that is the one served, the one last checked or the
   one whose scheduled Generation failed is only recorded as checked.
4. **The checks.** A moved head goes through a Refresh's checks. A name that now belongs to another
   repository, a repository too large or one Clavis can no longer read pauses a private schedule
   and tells every member once; for a public wiki the check is recorded and nothing more. Then the
   limits: the scheduler's own \$5 a day for public wikis, the quota and the private budget for a
   private schedule. An item that cannot go ahead (a limit reached, GitHub out of reach) is put
   off by ten minutes: the next tick takes it again, after the items more overdue.
5. **The Generation** runs as a child workflow under the repository's usual id, at most two at
   once. A run already going refuses it, and the item is put off, since that run may publish an
   older head. A public wiki's run belongs to the Platform and is recorded in
   `platform_refresh_runs`; a private one is a Generation Run of its Organization, and every member
   is told how it ends. A failure that spent money, or that a member must fix, marks the head as
   failed, not tried again until it moves; one before the run claimed anything is put off. After 50
   minutes a tick starts nothing new, and it waits for the runs it started.

Every read and write is an Activity; the workflow only sequences them, and the database holds the
state, so a tick that fails is simply started over by the next.

## Tenancy and row-level security

Clavis keeps Organizations apart in Postgres itself, not only in application code.

- **The services connect as `app_user`,** a role that row-level security binds. Migrations run as
  the tables' owner, which is never used for requests.
- **Every Organization's table has an `org_id`** and a policy: a row is visible, and writable,
  only when `org_id` equals the transaction's setting `app.current_org_id`.
- **`withOrgContext(db, orgId, fn)` sets that setting** at the start of a transaction, scoped to
  it. A transaction that never set it sees no Organization's rows at all.
- **Wikis come in two kinds.** A public repository's revision has `org_id` NULL: it is shared by
  every Organization and readable by anyone. A private repository's revision belongs to the
  Organization that generated it, even when two Organizations can both read the repository on
  GitHub ([ADR 0002](adr/0002-org-scoped-private-revisions.md)).
- **Better Auth's own tables are outside RLS** (users, sessions, Organizations, members,
  invitations), because sign-in reads them before any Organization is chosen. The `orgContext`
  middleware checks membership before a handler opens an Organization's context
  ([ADR 0006](adr/0006-auth-tables-not-under-rls.md)).
- **One Organization per account,** enforced by a unique index on `member.user_id`
  ([ADR 0010](adr/0010-one-organization-per-account.md)).
- **A tenancy suite proves it:** `apps/api-service/test/tenancy.test.ts` connects as `app_user` and
  tries to read and write across Organizations, and it fails when a table with an `org_id` has no
  policy.

## Who pays, and the limits

- **Clavis's key** (the Platform Key) pays for every public repository: one public wiki serves
  everyone, so it is generated once, consistently, with one model
  ([ADR 0004](adr/0004-platform-key-public-byok-private.md)). It also pays for an Organization's
  private repositories until that Organization saves its own key
  ([ADR 0011](adr/0011-clavis-key-for-private-repositories-within-limits.md)).
- **An Organization's own key** (OpenRouter) is stored encrypted with AES-256-GCM under
  `MASTER_KEY`, checked with the provider before it is saved, and never returned by the API.
- **Where Clavis pays, it limits in dollars,** each over a rolling 24 hours, priced from the token
  usage already stored on revisions and answers: \$5 a day of public wikis members start, for the
  whole platform, another \$5 of public wikis the scheduled refresh starts, and \$5 of private wikis
  and \$1 of questions per Organization. Each revision and answer records which
  key paid, so the sums read the right rows. A limit refuses new work; running work finishes.
- **Clavis's key runs Qwen3 235B on Amazon Bedrock**
  ([ADR 0013](adr/0013-clavis-key-runs-on-bedrock-in-production.md)); OpenRouter works too.

## Security without a sandbox

The agents cannot run anything: their tools are functions Clavis wrote, which only read one
checkout. So there is nothing for a sandbox to contain, and Clavis hardens the reads instead
([ADR 0005](adr/0005-no-sandbox-hardened-readonly-tools.md)):

- clones turn symlinks into plain text and never fetch submodules;
- every path is resolved and refused if it leaves its checkout;
- search is ripgrep, with time and output limits;
- GitHub tokens travel in the environment, never in a command's arguments or `.git/config`;
- the worker and the chat service run as an unprivileged user on a read-only filesystem, with
  memory, CPU and process limits;
- rendered pages show raw HTML as text, load no images, link only to the wiki's own pages and to
  `http(s)` URLs, and draw Mermaid in its strict mode.

## The decisions

Each decision is recorded as an ADR in [docs/adr](adr): what was decided, why, and what follows.

| ADR                                                                         | Decision                                                                                         |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| [0001](adr/0001-agentic-search-no-embeddings.md)                            | Agents search git checkouts with tools; no embeddings, no vector store.                          |
| [0002](adr/0002-org-scoped-private-revisions.md)                            | Public wikis are shared by everyone; private ones belong to one Organization.                    |
| [0003](adr/0003-temporal-for-generation-pipeline.md)                        | Generations run on Temporal, for durable execution with per-step retries.                        |
| [0004](adr/0004-platform-key-public-byok-private.md)                        | Clavis's key pays for public repositories; Organizations can bring their own.                    |
| [0005](adr/0005-no-sandbox-hardened-readonly-tools.md)                      | No execution sandbox: the agents' tools are read-only and hardened.                              |
| [0006](adr/0006-auth-tables-not-under-rls.md)                               | Better Auth's tables are outside row-level security; membership is checked in middleware.        |
| [0007](adr/0007-web-app-and-api-share-one-origin.md)                        | The web-app and the API share one origin, through Next's rewrites.                               |
| [0008](adr/0008-chat-runs-in-its-own-service.md)                            | Chat runs in its own service, so the API holds no model key and clones nothing.                  |
| [0009](adr/0009-chat-answers-arrive-through-a-final-tool.md)                | An answer arrives through a final `answer` tool, with structured sources.                        |
| [0010](adr/0010-one-organization-per-account.md)                            | An account belongs to exactly one Organization.                                                  |
| [0011](adr/0011-clavis-key-for-private-repositories-within-limits.md)       | Clavis's key may pay for private repositories, within dollar limits.                             |
| [0012](adr/0012-public-github-reads-use-installation-tokens.md)             | Public GitHub reads use the GitHub App's installation tokens, not a member's sign-in token.      |
| [0013](adr/0013-clavis-key-runs-on-bedrock-in-production.md)                | Clavis's key runs on Amazon Bedrock.                                                             |
| [0014](adr/0014-the-dispatcher-reads-due-schedules-across-organizations.md) | The scheduled refresh reads due private schedules across Organizations through one SQL function. |
