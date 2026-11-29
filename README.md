<p align="center">
  <img alt="" height="64" src=".github/logo.png">
</p>

<h1 align="center">Clavis</h1>

<p align="center">
  A wiki for every GitHub repository, written by an agent that reads the code, cited line by line.
</p>

<p align="center">
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-852416"></a>
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-strict-3178c6?logo=typescript&logoColor=white">
  <img alt="Next.js 16" src="https://img.shields.io/badge/Next.js-16-111111?logo=nextdotjs&logoColor=white">
  <img alt="Hono" src="https://img.shields.io/badge/Hono-API-e36002?logo=hono&logoColor=white">
  <img alt="Temporal" src="https://img.shields.io/badge/Temporal-workflows-141414?logo=temporal&logoColor=white">
  <img alt="Postgres with row-level security" src="https://img.shields.io/badge/Postgres-RLS-4169e1?logo=postgresql&logoColor=white">
  <img alt="Qwen3 on Amazon Bedrock or OpenRouter" src="https://img.shields.io/badge/Qwen3-Bedrock%20%7C%20OpenRouter-2b6f6a">
  <a href="CONTRIBUTING.md"><img alt="PRs welcome" src="https://img.shields.io/badge/PRs-welcome-2ea043"></a>
</p>

<p align="center">
  <img alt="Clavis" src=".github/banner.jpg" width="100%">
</p>

Clavis (Latin for "key": the one that opens a difficult text) turns a GitHub repository into a
browsable wiki and answers questions about it.

- **Add a repository.** Paste a GitHub URL. Clavis clones that exact commit.
- **An agent writes each page** by reading the code through a few read-only tools, the way a new
  engineer would: list a folder, grep, open a file.
- **Every claim points at its lines.** A page records the files and line ranges the agent really
  read, and links each one to GitHub at that commit.
- **Ask it anything.** A chat answers from the wiki and the code, shows what it is reading while
  it works, and lists the sources it rests on.

There is no vector database and no embedding step. The agent searches the checkout itself, so a
new commit needs no re-indexing, only a new read.

## What it does

- **Writes wikis from the code.** A Generation plans the pages from an inventory of the checkout
  (always an Overview and an Architecture page, plus topic pages that grow with the codebase),
  then an agent writes each topic page with `read_file`, `grep`, `glob` and `list_dir`. Diagrams
  are Mermaid, parsed headlessly before they are stored; one that still fails after two repairs is
  dropped, never shown broken.
- **Checks its citations.** A page's citations are what its agent read, not what it says it read.
  Before a wiki is published, every citation must name a real file and line range, no page may be
  empty, and every internal link must resolve. Each page opens with a folded "Written from n source
  files" box and ends with the same list, one row per file.
- **Keeps a public listing.** Once anyone generates a public repository's wiki, everyone can read
  it at `/wiki/{owner}/{repo}`, signed in or not, and find it in the searchable listing at `/wiki`.
  Coding agents get the same wiki as plain files: `llms.txt`, `llms-full.txt` and each page as
  `{slug}.md`.
- **Answers questions with their sources.** A chat is pinned to the wiki it started on, so a
  Refresh never changes what it answers from. The agent reads wiki pages and the code at that
  commit, shows each step as it goes ("Reading src/router.ts…", "Searching the code…"), and
  finishes by calling an `answer` tool with its Markdown and the code ranges and pages it rests
  on. Clavis checks those against what the agent really read, then lists them under the answer,
  grouped by file, with everything else it read folded below.
- **Works for teams.** An account belongs to one Organization. Admins invite people by GitHub
  username, set roles, and install the GitHub App to bring in private repositories. A member can
  share a chat with the Organization, which everyone then reads.
- **Limits what it spends, in dollars.** Clavis's own model key pays for public wikis and, until an
  Organization saves its own OpenRouter key, for its private repositories and questions. Each
  limit runs over a rolling 24 hours and is priced from the token usage Clavis already stores:
  \$5 a day of public wikis for the whole platform (at most 3 per Organization), \$5 a day of private
  wikis and \$1 a day of questions per Organization. Running work always finishes. An Organization
  on its own key keeps only counts: 100 Generations and 200 questions a day.

## How it works

Clavis is four processes from one TypeScript codebase, behind one origin.

```mermaid
flowchart LR
  Browser --> Web["web-app<br/>Next.js"]
  Web -- "/api/*" --> API["api<br/>Hono, Better Auth"]
  Web -- "chat routes" --> Chat["chat service"]
  API -- "start a Generation" --> Temporal[(Temporal)]
  Temporal --> Worker["worker<br/>generation agents"]
  API --> PG[(Postgres<br/>row-level security)]
  Worker --> PG
  Chat --> PG
  Worker --> Cache[("repo cache<br/>git checkouts")]
  Chat --> Cache
  Worker --> LLM["Qwen3 235B<br/>Bedrock or OpenRouter"]
  Chat --> LLM
```

<p align="center">
  <img alt="A Clavis wiki page with its sources box open, listing the files the agent read" src=".github/wiki.jpg" width="100%">
</p>

**What holds the design together.**

- **A Generation is a durable workflow.** Adding a repository or pressing Refresh starts a
  [Temporal](https://temporal.io) workflow: preflight, clone the commit, plan the outline, write the
  pages four at a time, build `llms.txt`, validate, publish, notify. Each step is an Activity that
  Temporal retries on its own, so a worker crash resumes mid-run instead of starting over.
- **A wiki is cached by what made it.** A revision is keyed by repository, commit and Generator
  Version (the prompts' version plus the model). A Refresh at an unchanged commit is free, and a
  failed run never replaces the wiki being served.
- **Search is agentic, with no embeddings** ([ADR 0001](docs/adr/0001-agentic-search-no-embeddings.md)).
  The agents grep and read a real checkout. Nothing to re-embed on each push, no chunking, no vector
  store.
- **The tools are read-only, so there is no sandbox**
  ([ADR 0005](docs/adr/0005-no-sandbox-hardened-readonly-tools.md)). Nothing runs the repository's
  code. Clones turn symlinks into plain text and never fetch submodules, every path is checked to
  stay inside its checkout, and search is ripgrep with time and output limits.
- **Tenancy lives in the database.** Every Organization's row carries an `org_id`, the services
  connect as a role that row-level security constrains, and each request's transaction sets the
  Organization it may see. A public wiki is shared by everyone; a private one belongs to the
  Organization that generated it ([ADR 0002](docs/adr/0002-org-scoped-private-revisions.md)).
- **Chat runs in its own service** ([ADR 0008](docs/adr/0008-chat-runs-in-its-own-service.md)). The
  internet-facing API holds no model key and clones nothing; the chat service does both, under its
  own memory and CPU limits.

**What the agents can reach for.**

| Tools             | What they do                                                           |
| ----------------- | ---------------------------------------------------------------------- |
| `read_file`       | numbered lines of one file of the checkout, a range at a time          |
| `grep`            | a regular expression across the checkout, with ripgrep                 |
| `glob` `list_dir` | find files by pattern, list a folder                                   |
| `read_wiki_page`  | one page of the repository's wiki (chat only)                          |
| `answer`          | the final answer and the code ranges and pages it rests on (chat only) |

The page agents get the first four. The chat agent gets all six, must call a tool at every step,
and ends on `answer` ([ADR 0009](docs/adr/0009-chat-answers-arrive-through-a-final-tool.md)), so
the answer's sources are structured data that Clavis checks, not a list the model types out.

<p align="center">
  <img alt="A Clavis chat: an answer with its sources grouped by file, and the next answer reading files live" src=".github/chat.jpg" width="100%">
</p>

More in [docs/architecture.md](docs/architecture.md), and every decision in [docs/adr](docs/adr).

## Stack

| Layer    | Choice                                                                    |
| -------- | ------------------------------------------------------------------------- |
| Monorepo | pnpm workspaces, TypeScript strict, Node 22                               |
| Web      | Next.js 16 App Router, React 19, Tailwind CSS 4, shadcn/ui, AI Elements   |
| API      | Hono, Better Auth (GitHub sign-in), zod contracts shared with the web-app |
| Pipeline | Temporal (TypeScript SDK): one workflow per Generation                    |
| Agents   | Vercel AI SDK 7; Qwen3 235B on Amazon Bedrock, or any model on OpenRouter |
| Data     | Postgres 17 with row-level security, Drizzle ORM and migrations           |
| GitHub   | an OAuth App to sign in, a GitHub App for private repositories            |
| Search   | ripgrep over git checkouts                                                |
| Diagrams | Mermaid 12, validated headlessly in the worker, drawn in the browser      |
| Quality  | Vitest, Playwright with axe, ESLint with module boundaries, Prettier      |

- **Bring your own key.** An Organization can save its own OpenRouter key, encrypted with
  AES-256-GCM. Clavis checks it with four tiny calls before storing it, and never returns it.
- **One origin.** The web-app proxies `/api/*`, so the session cookie stays host-only and there is
  no CORS ([ADR 0007](docs/adr/0007-web-app-and-api-share-one-origin.md)).

<p align="center">
  <img alt="The public listing of Clavis wikis, with its search" src=".github/listing.jpg" width="100%">
</p>

## Run it locally

You need Node 22.13 or later, pnpm 10, Docker, and git on your `PATH`.

```bash
cp .env.example .env                     # fill in the values below; the file explains each one
docker compose --profile app up -d --build
```

That builds the two images and starts everything: Postgres, Temporal, a migration step, the API,
the worker, the chat service and the web-app. Open <http://localhost:3000> and sign in with
GitHub.

To work on the code instead, start only Postgres and Temporal, then the four processes, each in
its own terminal:

```bash
docker compose up -d                     # Postgres 17 and Temporal (UI on http://localhost:8233)
pnpm install
pnpm --filter @clavis/api-service db:migrate
pnpm --filter @clavis/api-service dev:api      # the API, :3001
pnpm --filter @clavis/api-service dev:worker   # the Temporal worker
pnpm --filter @clavis/api-service dev:chat     # the chat service, :3002
pnpm dev:web                                   # the web-app, http://localhost:3000
```

**Env notes.**

- **Two GitHub integrations, both yours.** An OAuth App signs people in (callback
  `http://localhost:3000/api/auth/callback/github`): `GITHUB_CLIENT_ID` and
  `GITHUB_CLIENT_SECRET`. A GitHub App reads private repositories (Contents and Metadata
  read-only, Setup URL `http://localhost:3000/api/github/setup`, webhook off): `GITHUB_APP_ID`,
  `GITHUB_APP_SLUG` and `GITHUB_APP_PRIVATE_KEY_BASE64`.
- **Two secrets you generate.** `BETTER_AUTH_SECRET` and `MASTER_KEY`, each from
  `openssl rand -base64 32`. `MASTER_KEY` encrypts Organizations' saved keys: keep it, because
  changing it makes them unreadable.
- **Clavis's model key, one of two providers.** OpenRouter: `PLATFORM_LLM_PROVIDER=openrouter` and
  `PLATFORM_LLM_API_KEY`. Amazon Bedrock: `PLATFORM_LLM_PROVIDER=bedrock`, `BEDROCK_API_KEY` (a
  long-term key from the Bedrock console) and `BEDROCK_REGION`. Both default to Qwen3 235B A22B;
  another model must support tool calls and structured output.
- **Optional:** `GITHUB_APP_PLATFORM_INSTALLATION_ID`, the App installed on your own GitHub account,
  which then reads public repositories for every Organization with its own rate limit.
- **The limits are settings.** The dollar limits, the counts, the repository size cap and the
  agents' budgets all have defaults in `.env.example`. `0` on a dollar limit refuses that kind of
  work.
- **Compose is for your machine.** It uses development passwords and Temporal's dev server.

**Running your own copy for others.** The hosted Clavis runs at clavis.wiki; your copy sets its
own domain. `BETTER_AUTH_URL` and both GitHub Apps' URLs move to it, behind HTTPS and with real
passwords. The privacy policy and the terms (`/privacy`, `/terms`) describe the hosted Clavis:
they name its operator, AWS as its host, and its limits. Rewrite them to say what your copy does,
or remove them, and set `LEGAL_CONTACT_EMAIL` (see `apps/web-app/.env.example`) to your own
address.

[docs/development.md](docs/development.md) covers every route, setting and process in detail.

## Commands

```bash
pnpm test                 # every package; the api-service suites need Postgres
pnpm lint                 # comment rules, Next route types, ESLint with module boundaries
pnpm typecheck            # tsc across every package
pnpm format               # prettier --write
pnpm --filter @clavis/web-app test:browser   # Playwright and axe, on a build made for stub services
```

Each checkout runs its api-service tests against a database of its own, named after its branch,
so two worktrees can test at once.

## Layout

```
apps/
  api-service/   all business logic: the API, the Temporal worker, the chat service,
                 Drizzle schema and migrations with RLS, the agents and their tools
  web-app/       Next.js: public wikis, the listing, the Workspace, chat, settings;
                 no database access, it renders what the API returns
packages/
  shared/        zod schemas for every API response, parsed on both sides
docs/
  adr/           the architecture decisions
  architecture.md, development.md, brand.md
infra/           Postgres's first-start script (roles and databases)
tools/lint/      the repository's own lint rules
```

## What's next

- **Webhooks:** refresh a wiki when its repository's default branch moves.
- **Memory:** let the chat remember what an Organization has already asked and learned.

## Contributing

Contributions are welcome.

- [CONTRIBUTING.md](CONTRIBUTING.md): setup, the checks every change must pass, and the
  conventions the codebase holds to.
- [CONTEXT.md](CONTEXT.md): the vocabulary (a Generation, not "indexing"; an Organization, not a
  team).
- [SECURITY.md](SECURITY.md): how to report a vulnerability privately.

## License

[MIT](LICENSE) © Youssef Fadhloun. The Clavis name and logo are not covered by the licence; see
[NOTICE.md](NOTICE.md), which also lists the bundled fonts.
