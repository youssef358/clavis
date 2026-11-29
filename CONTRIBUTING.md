# Contributing to Clavis

Thanks for helping. Issues, questions and pull requests are all welcome. For anything larger than
a small fix, open an issue first so we can agree on the shape before you write the code.

By contributing, you agree that your contribution is licensed under the [MIT License](LICENSE),
the project's licence. There is no contributor licence agreement to sign.

## Set up

You need Node 22.13 or later, pnpm 10, Docker, and git on your `PATH`.

```bash
cp .env.example .env                           # the file explains each variable
docker compose up -d                           # Postgres 17 and Temporal's dev server
pnpm install
pnpm --filter @clavis/api-service db:migrate
pnpm test
```

Then run the four processes, each in its own terminal, and open <http://localhost:3000>:

```bash
pnpm --filter @clavis/api-service dev:api      # the API, :3001
pnpm --filter @clavis/api-service dev:worker   # the Temporal worker
pnpm --filter @clavis/api-service dev:chat     # the chat service, :3002
pnpm dev:web                                   # the web-app, :3000
```

Signing in needs your own GitHub OAuth App, and private repositories your own GitHub App; the
README's "Run it locally" says how to create both. Generating a wiki needs a model key: OpenRouter
or Amazon Bedrock. The tests need neither: they run against Postgres, with model calls mocked.

[docs/development.md](docs/development.md) describes every route, setting and process, and
[docs/architecture.md](docs/architecture.md) how they fit together.

## The checks every change must pass

CI runs these on every pull request, and a change merges only when they pass:

```bash
pnpm format:check     # Prettier
pnpm lint             # the comment rules, Next's route types, ESLint with module boundaries
pnpm typecheck        # tsc in every package
pnpm test             # every package; the api-service suites need Postgres running
```

CI also builds the web-app, runs the browser tests and the stream-proxy check, and builds both
Docker images. If you change the web-app, run the browser tests locally first; the build they need
is described in [docs/development.md](docs/development.md), under "Browser tests".

Each checkout gets a test database of its own, named after its branch, so tests in two worktrees
never collide. Run one api-service test file with `pnpm --filter @clavis/api-service test <name>`
(no `--`).

## Conventions

- **Commits follow [Conventional Commits](https://www.conventionalcommits.org):**
  `type(scope): subject`, with a lower-case subject, for example
  `fix(web): keep the question when sign-in returns`. A commit hook runs commitlint, ESLint and
  Prettier on what you stage.
- **Comments explain the code, in their own words.** They say what the code does and why. They
  never point at a document, a decision record, a ticket, a pull request or a date: those go stale,
  and the reader may not have them. `pnpm lint` refuses such comments.
- **Tests state the correct behaviour.** A fake models what the real service does. When a test
  fails, fix the code, not the fake.
- **Tenancy is enforced by Postgres.** Every table that belongs to an Organization has an `org_id`
  under row-level security, and feature code reads it only inside `withOrgContext`. A new such
  table needs its policy and a case in `apps/api-service/test/tenancy.test.ts`.
- **Module boundaries are lint rules.** Each folder of `apps/api-service/src` has an import
  policy in `eslint.config.mjs`; a new folder fails lint until it has one. The web-app goes
  `app` → `components` → `lib`, and never imports api-service.
- **The vocabulary is [CONTEXT.md](CONTEXT.md)'s.** A Generation, not "indexing"; an
  Organization, not a team or a tenant.
- **A decision that changes the design gets an ADR** in [docs/adr](docs/adr): what was decided,
  why, and what follows from it.
- **The web-app follows the brand sheet**, [docs/brand.md](docs/brand.md): its colour tokens are
  checked for WCAG 2.2 AA contrast by a test.

## Pull requests

- Give the pull request a title in the commit convention and a description that starts with what
  changes and why, then how you tested it.
- When it changes a screen, add a screenshot of that screen before and after.
- Keep it to one change. Two unrelated fixes are two pull requests.

## Security

Never report a vulnerability in a public issue. See [SECURITY.md](SECURITY.md).
