import { join } from "node:path";
import js from "@eslint/js";
import tseslint from "typescript-eslint";
import prettier from "eslint-config-prettier";
import boundaries from "eslint-plugin-boundaries";
import nextCoreWebVitals from "eslint-config-next/core-web-vitals";
import clavis from "./tools/lint/eslint-plugin.mjs";

const API = "apps/api-service";
const WEB = "apps/web-app";

// eslint-config-next's flat config (Next 16 removed `next lint`), confined to the
// web-app's TypeScript: its objects match every file in the repository by
// default. Its global-ignores object is dropped (the ignores below cover .next
// and *.d.ts), and so is its Babel parser for JavaScript, which needs `next`
// resolvable from eslint-config-next: limited to .ts/.tsx, its own
// next/typescript object hands those files back to typescript-eslint's parser.
const nextForWebApp = nextCoreWebVitals
  .filter((config) => config.files !== undefined || config.rules !== undefined)
  .map((config) => ({ ...config, files: [`${WEB}/**/*.{ts,tsx}`] }));

// Shared by the all-TypeScript block and the feature-code block below: a later
// block that sets no-restricted-syntax replaces the earlier block's options
// for the files it matches instead of adding to them, so both must list it.
const useTxInsideWithOrgContext = {
  selector:
    "CallExpression[callee.name='withOrgContext'] :matches(ArrowFunctionExpression, FunctionExpression) Identifier[name='db']",
  message:
    "Inside withOrgContext, use the provided tx — the outer db runs outside the org context.",
};

// Better Auth's tables have no row-level security, so feature code never touches
// them: an org-scoped query could read every Organization's rows. src/db/schema.ts
// re-exports every one of them, so a path rule cannot keep them out: the table names
// themselves are restricted. orgInvitations is the app's own table, kept outside
// row-level security beside them because an invited account reads it before it is a
// member.
const AUTH_TABLES = [
  "account",
  "invitation",
  "member",
  "orgInvitations",
  "organization",
  "session",
  "user",
  "verification",
];
const AUTH_TABLE_MESSAGE =
  "Auth tables have no row-level security: reach them only through src/auth (isMember, getGithubAccessToken, the Organization and invitation flows).";

export default tseslint.config(
  {
    ignores: [
      "**/dist/**",
      "**/.next/**",
      "**/drizzle/**", // generated migration SQL
      "**/*.d.ts",
      // The repo cache (REPO_CACHE_DIR, default <repo root>/.cache/repos) holds
      // other people's repositories: never ours to lint, and ESLint 10 would
      // also load and run a clone's own eslint.config.js.
      "**/.cache/**",
      // Claude Code's worktrees (.claude/worktrees/) are whole copies of the repository:
      // linted from the main checkout, every copy is type-checked and ESLint runs out of
      // memory. .prettierignore skips .claude/ for the same reason.
      "**/.claude/**",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    // type-aware rules need each file to belong to a tsconfig project;
    // projectService resolves the nearest tsconfig per package
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    // this config file and any other plain-JS tooling files are not in a
    // tsconfig project, so type-checked rules must be off for them
    files: ["**/*.mjs", "**/*.js", "**/*.cjs"],
    extends: [tseslint.configs.disableTypeChecked],
  },
  {
    files: ["**/*.ts", "**/*.tsx"],
    rules: {
      "no-restricted-syntax": ["error", useTxInsideWithOrgContext],
    },
  },
  {
    // Comments explain the code in their own words: no decision records, numbered
    // constraints, plans, tasks, design-document sections, dates or testing sessions.
    // tools/lint/check-comments.mjs checks the files ESLint does not lint.
    files: ["**/*.{ts,tsx,mjs,cjs,js}"],
    plugins: { clavis },
    rules: { "clavis/no-document-references": "error" },
  },
  {
    // Module boundaries of api-service. An import from one module into another needs a
    // policy below; anything without one is an error. test/lint-boundaries.test.ts proves
    // the rules fire.
    files: [`${API}/src/**/*.ts`, `${API}/scripts/**/*.ts`],
    plugins: { boundaries },
    settings: {
      // Without this resolver the NodeNext ".js" specifiers resolve to nothing
      // and boundaries/dependencies passes every import silently. The absolute
      // path keeps it working when ESLint runs from apps/api-service (Vitest).
      "import/resolver": {
        typescript: {
          alwaysTryTypes: true,
          project: join(import.meta.dirname, API, "tsconfig.json"),
        },
      },
      // Element and file patterns are relative to the repo root, whatever the cwd.
      "boundaries/root-path": import.meta.dirname,
      // pnpm links workspace packages to their source inside the repo, which
      // boundaries would report as unknown local files. They are packages.
      "boundaries/flag-as-external": { customSourcePatterns: ["@clavis/*"] },
      // One element per folder of src. A file takes the first matching type,
      // so workflows comes before the temporal folder that contains it.
      "boundaries/elements": [
        { type: "workflows", pattern: `${API}/src/temporal/workflows` },
        { type: "temporal", pattern: `${API}/src/temporal` },
        { type: "http", pattern: `${API}/src/http` },
        { type: "auth", pattern: `${API}/src/auth` },
        { type: "db", pattern: `${API}/src/db` },
        { type: "github", pattern: `${API}/src/github` },
        { type: "clone", pattern: `${API}/src/clone` },
        { type: "repos", pattern: `${API}/src/repos` },
        { type: "wiki", pattern: `${API}/src/wiki` },
        { type: "llm", pattern: `${API}/src/llm` },
        { type: "tools", pattern: `${API}/src/tools` },
        // Pure Markdown readers shared by the pipeline and Q&A: they import no other module.
        { type: "markdown", pattern: `${API}/src/markdown` },
        { type: "generation", pattern: `${API}/src/generation` },
        { type: "source", pattern: `${API}/src/source` },
        { type: "refresh", pattern: `${API}/src/refresh` },
        { type: "notifications", pattern: `${API}/src/notifications` },
        { type: "qa", pattern: `${API}/src/qa` },
        { type: "chat", pattern: `${API}/src/chat` },
        { type: "scripts", pattern: `${API}/scripts` },
      ],
      // Single files are classified by category: boundaries 7 deprecates
      // file-mode elements, and an element always matches a whole folder.
      "boundaries/files": [
        { category: "config", pattern: `${API}/src/config.ts` },
        { category: "paths", pattern: `${API}/src/paths.ts` },
        { category: "load-env", pattern: `${API}/src/load-env.ts` },
        {
          category: "entrypoint",
          pattern: [
            `${API}/src/http/server.ts`,
            `${API}/src/temporal/main.ts`,
            `${API}/src/chat/server.ts`,
            `${API}/scripts/*.ts`,
          ],
        },
        { category: "temporal-client", pattern: `${API}/src/temporal/{client,ids}.ts` },
        { category: "db-schema", pattern: `${API}/src/db/{schema,auth-schema}.ts` },
        { category: "wiki-identity", pattern: `${API}/src/wiki/identity.ts` },
      ],
    },
    rules: {
      // The dependency rules skip a file that matches no element and no
      // category, so a new folder must be classified before it is checked.
      "boundaries/no-unknown-files": "error",
      // Tripwire: if the resolver ever breaks, every import lands here.
      "boundaries/no-unknown-dependencies": "error",
      "boundaries/dependencies": [
        "error",
        {
          default: "disallow",
          // Imports inside one element are not checked (client.ts and ids.ts
          // get their own copy of this rule below). When several policies
          // match one import, the last one wins.
          policies: [
            // config.ts and load-env.ts read REPO_ROOT from paths.ts. paths.ts
            // imports no module, and neither of the other two imports the other.
            {
              from: { file: { categories: ["config", "load-env"] } },
              allow: { to: { file: { categories: "paths" } } },
            },
            // Only a process entrypoint (server.ts, main.ts, a script) imports
            // load-env.ts, so no module reads .env as a side effect of being imported.
            {
              from: { file: { categories: "entrypoint" } },
              allow: { to: { file: { categories: "load-env" } } },
            },
            // Workflow code is replayed and must stay deterministic: internal
            // modules only as `import type` (job.ts's shapes, the Activities
            // type), which the bundler erases. boundaries reads
            // `import { type X }` as a value import, so write `import type`.
            {
              from: { element: { type: "workflows" } },
              allow: {
                to: { element: { type: ["generation", "wiki", "llm", "temporal"] } },
                dependency: { kind: "type" },
              },
            },
            // The worker side composes the pipeline: activities call into every
            // module, main.ts wires the process.
            {
              from: { element: { type: "temporal" } },
              allow: {
                to: [
                  {
                    element: {
                      type: [
                        "generation",
                        "wiki",
                        "llm",
                        "tools",
                        "clone",
                        "github",
                        "db",
                        "notifications",
                        "source",
                        "refresh",
                        // The scheduled refresh runs a Refresh's checks before it generates.
                        "repos",
                      ],
                    },
                  },
                  { file: { categories: "config" } },
                ],
              },
            },
            // The Schedule names its workflow by the registered name, typed by the workflow.
            {
              from: { element: { type: "temporal" } },
              allow: { to: { element: { type: "workflows" } }, dependency: { kind: "type" } },
            },
            // HTTP handlers call modules; they never query tables themselves.
            // llm: the LLM Configuration routes (src/llm/models.ts does not
            // import bedrock.ts, so the API process never loads Bedrock).
            {
              from: { element: { type: "http" } },
              allow: {
                to: [
                  {
                    element: {
                      type: ["auth", "db", "github", "llm", "notifications", "repos", "wiki"],
                    },
                  },
                  { file: { categories: ["temporal-client", "config"] } },
                ],
              },
            },
            {
              from: { element: { type: "http" } },
              disallow: { to: { file: { categories: "db-schema" } } },
              message:
                "HTTP handlers never query tables: move the query into a module (src/repos) and call it.",
            },
            // The Workspace list reads what each repository serves (wiki, through
            // getServingRevision) and what the member was told (notifications);
            // never the pipeline itself.
            {
              from: { element: { type: "repos" } },
              allow: { to: { element: { type: ["db", "github", "wiki", "notifications"] } } },
            },
            {
              from: { element: { type: ["auth", "github", "llm"] } },
              allow: { to: [{ element: { type: "db" } }, { file: { categories: "config" } }] },
            },
            // A checkout is keyed by a normalised SHA: clone needs
            // normalizeCommitSha and nothing else from wiki.
            {
              from: { element: { type: "clone" } },
              allow: { to: { file: { categories: "wiki-identity" } } },
            },
            {
              from: { element: { type: "wiki" } },
              allow: { to: { element: { type: ["db", "llm"] } } },
            },
            {
              from: { element: { type: "tools" } },
              allow: { to: { element: { type: ["clone", "wiki"] } } },
            },
            {
              from: { element: { type: "notifications" } },
              allow: { to: { element: { type: "db" } } },
            },
            // Q&A: Chat Sessions, chat start's visibility check, the pinned revision's
            // wiki, the checkout at its commit with the repository tools, and the model.
            // Never the pipeline, the Temporal worker or the HTTP layer.
            {
              from: { element: { type: "qa" } },
              allow: {
                to: {
                  element: {
                    type: ["db", "wiki", "source", "clone", "tools", "llm", "markdown", "github"],
                  },
                },
              },
            },
            // config.ts for its types only (ChatLimits, the Platform Key's settings): the
            // chat service's entrypoint parses the configuration and passes the values in.
            // boundaries reads `import { type X }` as a value import, so write `import type`.
            {
              from: { element: { type: "qa" } },
              allow: { to: { file: { categories: "config" } }, dependency: { kind: "type" } },
            },
            {
              from: { element: { type: "generation" } },
              allow: {
                to: [
                  {
                    element: {
                      type: [
                        "wiki",
                        "llm",
                        "tools",
                        "clone",
                        "github",
                        "db",
                        "notifications",
                        "source",
                        "markdown",
                        "refresh",
                        // Who is told about a scheduled run: every member, read through auth.
                        "auth",
                      ],
                    },
                  },
                  { file: { categories: "config" } },
                ],
              },
            },
            // Source resolution and the visibility reconciliation, shared by preflight and chat
            // start: git, GitHub, the database and the wiki's quarantine, never the pipeline,
            // so a process that checks visibility loads no Temporal.
            {
              from: { element: { type: "source" } },
              allow: { to: { element: { type: ["clone", "db", "github", "wiki"] } } },
            },
            // The scheduled refresh's due times, checks and visibility sweep: the database, git,
            // GitHub and the wiki's quarantine. The pipeline calls into it, never the reverse.
            {
              from: { element: { type: "refresh" } },
              allow: {
                to: [
                  { element: { type: ["clone", "db", "github", "source", "wiki"] } },
                  { file: { categories: "config" } },
                ],
              },
            },
            // The chat service, a process of its own: its routes call Q&A and the read side
            // (membership, the Workspace, the served revision), and server.ts
            // wires the process; it alone loads .env, through the entrypoint
            // policy above. Nothing imports the service, and it never imports
            // the API's HTTP layer: the two share src/auth instead.
            {
              from: { element: { type: "chat" } },
              allow: {
                to: [
                  {
                    element: {
                      type: [
                        "auth",
                        "clone",
                        "db",
                        "github",
                        "llm",
                        "qa",
                        "repos",
                        "source",
                        "wiki",
                      ],
                    },
                  },
                  { file: { categories: "config" } },
                ],
              },
            },
            // Dev and container scripts. The container smoke drives git, ripgrep and the
            // Mermaid validator through the product's own wrappers (clone, tools,
            // generation); the one-off reduction to one Organization per account goes
            // through src/auth, the only accessor of the auth tables; nothing on the API side.
            {
              from: { element: { type: "scripts" } },
              allow: {
                to: [
                  { element: { type: ["auth", "db", "llm", "clone", "tools", "generation"] } },
                  { file: { categories: "config" } },
                ],
              },
            },
          ],
        },
      ],
    },
  },
  {
    // client.ts and ids.ts are all the API process loads from src/temporal, but
    // they share the temporal element with activities.ts, worker.ts and main.ts,
    // and the rule above never checks an import inside one element. So these
    // two files get their own copy of the rule, with checkInternals on and an
    // allow-list: ids.ts, and the workflow and its input as types only.
    // Starting a Generation therefore never pulls the pipeline into the API.
    files: [`${API}/src/temporal/{client,ids}.ts`],
    rules: {
      "boundaries/dependencies": [
        "error",
        {
          default: "disallow",
          checkInternals: true,
          message:
            "src/temporal/client.ts and ids.ts run in the API process: they import ids.ts, and only types from src/generation and the workflow.",
          policies: [
            {
              from: { file: { categories: "temporal-client" } },
              allow: { to: { file: { categories: "temporal-client" } } },
            },
            {
              from: { file: { categories: "temporal-client" } },
              allow: {
                to: { element: { type: ["generation", "workflows"] } },
                dependency: { kind: "type" },
              },
            },
          ],
        },
      ],
      // boundaries does not check packages: keep the worker runtime out too.
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              regex: "^@temporalio/(worker|activity)$",
              allowTypeImports: true,
              message:
                "src/temporal/client.ts and ids.ts run in the API process, which never loads Temporal's worker or activity runtime.",
            },
          ],
        },
      ],
    },
  },
  {
    // Feature code. src/auth (orgContext and the session reader included) is the
    // sanctioned accessor of the auth tables, and src/db defines them.
    files: [`${API}/src/**/*.ts`, `${API}/scripts/**/*.ts`],
    ignores: [`${API}/src/auth/**`, `${API}/src/db/**`],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["**/db/schema.js", "**/db/auth-schema.js"],
              importNames: AUTH_TABLES,
              message: AUTH_TABLE_MESSAGE,
            },
          ],
        },
      ],
      // createDb() hands drizzle the whole schema, auth tables included, so
      // `tx.query.member` reaches one with no import at all. This catches the
      // direct form on a db or tx (`deps.db` too); an aliased query object, a
      // dynamic import() or raw SQL still gets through.
      "no-restricted-syntax": [
        "error",
        useTxInsideWithOrgContext,
        {
          selector: `MemberExpression[property.name=/^(${AUTH_TABLES.join("|")})$/][object.type='MemberExpression'][object.property.name='query']:matches([object.object.name=/^(db|tx)$/], [object.object.property.name=/^(db|tx)$/])`,
          message: AUTH_TABLE_MESSAGE,
        },
      ],
    },
  },
  {
    // Workflow code loads no package but Temporal's workflow API (boundaries
    // above already limits its internal imports to types). Type-only imports
    // are erased by the bundler, so they stay allowed.
    files: [`${API}/src/temporal/workflows/**/*.ts`],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              regex: "^(?!\\.|@temporalio/workflow$)",
              allowTypeImports: true,
              message:
                "Workflow code is replayed and must stay deterministic: import only @temporalio/workflow, and internal modules only with `import type`.",
            },
          ],
        },
      ],
    },
  },
  ...nextForWebApp,
  {
    // Where @next/next/no-html-link-for-pages finds the routes (it looks in the
    // working directory by default, and warns once that it has no pages folder).
    files: [`${WEB}/**/*.{ts,tsx}`],
    settings: { next: { rootDir: join(import.meta.dirname, WEB) } },
  },
  {
    // CommonJS tooling: the web-app's Turbopack loader (Turbopack loads loaders
    // with require).
    files: ["**/*.cjs"],
    languageOptions: {
      sourceType: "commonjs",
      globals: { require: "readonly", module: "writable" },
    },
    rules: { "@typescript-eslint/no-require-imports": "off" },
  },
  {
    // Module boundaries of the web-app: routes compose components, components use lib, and
    // lib (env, API clients, wiki paths) depends on neither. Every folder of apps/web-app is
    // an element, so a new one fails boundaries/no-unknown-files until it gets a policy here.
    // Tests and the config files at the app's root are tooling, outside the boundaries, as
    // api-service's tests are.
    files: [`${WEB}/**/*.{ts,tsx}`],
    ignores: [`${WEB}/test/**`, `${WEB}/*.ts`],
    plugins: { boundaries },
    settings: {
      // The "@/…" alias, through the web-app's tsconfig paths. eslint-config-next's
      // own resolvers find it today too; naming the project keeps that from
      // depending on where ESLint runs.
      "import/resolver": {
        typescript: {
          alwaysTryTypes: true,
          project: join(import.meta.dirname, WEB, "tsconfig.json"),
        },
      },
      "boundaries/root-path": import.meta.dirname,
      "boundaries/flag-as-external": { customSourcePatterns: ["@clavis/*"] },
      "boundaries/elements": [
        { type: "web-app", pattern: `${WEB}/app` },
        { type: "web-components", pattern: `${WEB}/components` },
        { type: "web-lib", pattern: `${WEB}/lib` },
      ],
    },
    rules: {
      "boundaries/no-unknown-files": "error",
      "boundaries/no-unknown-dependencies": "error",
      "boundaries/dependencies": [
        "error",
        {
          default: "disallow",
          policies: [
            {
              from: { element: { type: "web-app" } },
              allow: { to: { element: { type: ["web-components", "web-lib"] } } },
            },
            {
              from: { element: { type: "web-components" } },
              allow: { to: { element: { type: "web-lib" } } },
            },
          ],
        },
      ],
    },
  },
  {
    // The web-app reaches api-service over HTTP only: it has no business logic and
    // no database access, so it never imports the service's code, by package name or
    // by path. Shared shapes live in @clavis/shared.
    files: [`${WEB}/**/*.{ts,tsx,mjs,cjs,js}`],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              regex: "(^|/)api-service(/|$)",
              message:
                "The web-app talks to api-service over HTTP only: put shared shapes in @clavis/shared.",
            },
          ],
        },
      ],
    },
  },
  prettier, // must stay last: disables rules that fight the formatter
);
