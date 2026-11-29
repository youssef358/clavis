import { join } from "node:path";
import { ESLint } from "eslint";
import tseslint from "typescript-eslint";
import { beforeAll, describe, expect, it } from "vitest";
import { REPO_ROOT } from "../src/paths.js";

// Proves the module-boundary rules in the root eslint.config.mjs fire. They pass
// silently when misconfigured (an unresolvable import is simply not checked), so a
// green `pnpm lint` alone says nothing about them. It also pins the global ignore
// that keeps the repo cache out of lint, which an empty cache would never miss.
//
// Each boundary case lints synthetic text through ESLint's Node API with the repo's
// real config, as if it sat at the given path. Most of those paths do not exist: with
// type-aware linting on, ESLint refuses any file outside the TypeScript project ("was
// not found by the project service"), and none of the rules under test reads type
// information, so the type-checked rules are switched off for these runs.

const API = join(REPO_ROOT, "apps", "api-service");
const GOVERNED = /^(boundaries\/|no-restricted-|@typescript-eslint\/no-restricted-imports$)/;

let eslint: ESLint;

beforeAll(() => {
  eslint = new ESLint({ cwd: REPO_ROOT, overrideConfig: tseslint.configs.disableTypeChecked });
});

/** The governed rules a file reports, sorted; "fatal" when it does not even parse. */
async function violations(file: string, code: string): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath: join(API, file) });
  if (!result) throw new Error(`ESLint returned no result for ${file}`);
  const ids = result.messages
    .filter((m) => m.fatal === true || GOVERNED.test(m.ruleId ?? ""))
    .map((m) => (m.fatal === true ? "fatal" : (m.ruleId ?? "fatal")));
  return [...new Set(ids)].sort();
}

describe("module boundaries", () => {
  it("rejects an import that crosses into a module no policy allows", async () => {
    expect(
      await violations(
        "src/wiki/lint-probe.ts",
        'import { createApp } from "../http/app.js";\nexport const probe = createApp;\n',
      ),
    ).toEqual(["boundaries/dependencies"]);
  });

  it("lets an allowed import through, so the resolver sees NodeNext .js specifiers", async () => {
    // If the TypeScript resolver broke, this import would land in
    // boundaries/no-unknown-dependencies instead of passing.
    expect(
      await violations(
        "src/wiki/lint-probe.ts",
        'import { withOrgContext } from "../db/client.js";\nexport const probe = withOrgContext;\n',
      ),
    ).toEqual([]);
  });

  it("checks dynamic imports too", async () => {
    expect(
      await violations(
        "src/wiki/lint-probe.ts",
        'export const probe = await import("../http/app.js");\n',
      ),
    ).toEqual(["boundaries/dependencies"]);
  });

  it("keeps table queries out of the HTTP layer", async () => {
    expect(
      await violations(
        "src/http/lint-probe.ts",
        'import { repos } from "../db/schema.js";\nexport const probe = repos;\n',
      ),
    ).toEqual(["boundaries/dependencies"]);
  });

  it("lets the Workspace read what is served and what a member was told, not the pipeline", async () => {
    expect(
      await violations(
        "src/repos/lint-probe.ts",
        'import { loadWikiView } from "../wiki/serving.js";\nimport { latestRepoNotice } from "../notifications/inbox.js";\nexport const probe = [loadWikiView, latestRepoNotice];\n',
      ),
    ).toEqual([]);
    expect(
      await violations(
        "src/repos/lint-probe.ts",
        'import { finishRun } from "../generation/runs.js";\nexport const probe = finishRun;\n',
      ),
    ).toEqual(["boundaries/dependencies"]);
  });

  it("lets workflow code import internal modules only as types", async () => {
    expect(
      await violations(
        "src/temporal/workflows/lint-probe.ts",
        'import { GENERATOR_CODE_VERSION } from "../../generation/version.js";\nexport const probe = GENERATOR_CODE_VERSION;\n',
      ),
    ).toEqual(["boundaries/dependencies"]);
    expect(
      await violations(
        "src/temporal/workflows/lint-probe.ts",
        'import type { GenerateWikiInput } from "../../generation/job.js";\nexport type Probe = GenerateWikiInput;\n',
      ),
    ).toEqual([]);
  });

  it("keeps every package but @temporalio/workflow out of workflow code", async () => {
    expect(
      await violations(
        "src/temporal/workflows/lint-probe.ts",
        'import { generateText } from "ai";\nexport const probe = generateText;\n',
      ),
    ).toEqual(["@typescript-eslint/no-restricted-imports"]);
  });

  it("keeps the pipeline out of the Temporal client the API loads", async () => {
    expect(
      await violations(
        "src/temporal/client.ts",
        'import { runPreflight } from "../generation/preflight.js";\nexport const probe = runPreflight;\n',
      ),
    ).toEqual(["boundaries/dependencies"]);
  });

  it("keeps the worker side of src/temporal out of the Temporal client", async () => {
    // client.ts shares the temporal element with activities.ts, and boundaries
    // skips an import inside one element unless checkInternals is on.
    expect(
      await violations(
        "src/temporal/client.ts",
        'import { createActivities } from "./activities.js";\nexport const probe = createActivities;\n',
      ),
    ).toEqual(["boundaries/dependencies"]);
    expect(
      await violations(
        "src/temporal/client.ts",
        'import { Worker } from "@temporalio/worker";\nexport const probe = Worker;\n',
      ),
    ).toEqual(["@typescript-eslint/no-restricted-imports"]);
  });

  it("lets only a process entrypoint load .env", async () => {
    expect(
      await violations(
        "src/generation/lint-probe.ts",
        'import { loadEnv } from "../load-env.js";\nexport const probe = loadEnv;\n',
      ),
    ).toEqual(["boundaries/dependencies"]);
  });

  it("lets a script drive git, ripgrep and the Mermaid validator, but not the API", async () => {
    // scripts/container-smoke.ts checks the image through the product's own wrappers.
    expect(
      await violations(
        "scripts/lint-probe.ts",
        'import { runGit } from "../src/clone/git.js";\n' +
          'import { runRipgrep } from "../src/tools/ripgrep.js";\n' +
          'import { createMermaidValidator } from "../src/generation/mermaid/validator.js";\n' +
          "export const probe = [runGit, runRipgrep, createMermaidValidator];\n",
      ),
    ).toEqual([]);
    expect(
      await violations(
        "scripts/lint-probe.ts",
        'import { createApp } from "../src/http/app.js";\nexport const probe = createApp;\n',
      ),
    ).toEqual(["boundaries/dependencies"]);
  });

  it("keeps the pipeline out of source resolution, which chat start shares", async () => {
    // src/generation/failures.ts loads Temporal's activity runtime.
    expect(
      await violations(
        "src/source/lint-probe.ts",
        'import { userFixable } from "../generation/failures.js";\nexport const probe = userFixable;\n',
      ),
    ).toEqual(["boundaries/dependencies"]);
    expect(
      await violations(
        "src/source/lint-probe.ts",
        'import { lsRemoteHead } from "../clone/git.js";\n' +
          'import { listInstallations } from "../github/installations.js";\n' +
          'import { quarantinePublicRevisions } from "../wiki/store.js";\n' +
          "export const probe = [lsRemoteHead, listInstallations, quarantinePublicRevisions];\n",
      ),
    ).toEqual([]);
  });

  it("keeps the shared Markdown readers free of every other module", async () => {
    expect(
      await violations(
        "src/markdown/lint-probe.ts",
        'import { fenceMermaid } from "../generation/mermaid/blocks.js";\nexport const probe = fenceMermaid;\n',
      ),
    ).toEqual(["boundaries/dependencies"]);
    expect(
      await violations(
        "src/generation/lint-probe.ts",
        'import { writesToolCallAsText } from "../markdown/tool-call-text.js";\nexport const probe = writesToolCallAsText;\n',
      ),
    ).toEqual([]);
  });

  it("keeps Q&A and the chat service out of the API process", async () => {
    // The API holds no Platform Key and clones nothing: answering is the chat
    // service's alone.
    expect(
      await violations(
        "src/http/lint-probe.ts",
        'import { createAnswerer } from "../qa/answer.js";\nexport const probe = createAnswerer;\n',
      ),
    ).toEqual(["boundaries/dependencies"]);
    expect(
      await violations(
        "src/http/lint-probe.ts",
        'import { createChatApp } from "../chat/app.js";\nexport const probe = createChatApp;\n',
      ),
    ).toEqual(["boundaries/dependencies"]);
  });

  it("lets the chat service compose Q&A and src/auth, but never the API's HTTP layer", async () => {
    expect(
      await violations(
        "src/chat/lint-probe.ts",
        'import { listChatSessions } from "../qa/sessions.js";\n' +
          'import { orgContext } from "../auth/org-context.js";\n' +
          'import { parseChatConfig } from "../config.js";\n' +
          "export const probe = [listChatSessions, orgContext, parseChatConfig];\n",
      ),
    ).toEqual([]);
    expect(
      await violations(
        "src/chat/lint-probe.ts",
        'import { createApp } from "../http/app.js";\nexport const probe = createApp;\n',
      ),
    ).toEqual(["boundaries/dependencies"]);
  });

  it("lets the chat service's entrypoint load .env, and no other file of src/chat", async () => {
    const loadsEnv = 'import { loadEnv } from "../load-env.js";\nexport const probe = loadEnv;\n';
    expect(await violations("src/chat/server.ts", loadsEnv)).toEqual([]);
    expect(await violations("src/chat/app.ts", loadsEnv)).toEqual(["boundaries/dependencies"]);
  });

  it("rejects a file in a folder no element classifies", async () => {
    expect(await violations("src/unclassified/lint-probe.ts", "export const probe = 1;\n")).toEqual(
      ["boundaries/no-unknown-files"],
    );
  });
});

describe("auth tables stay out of feature code", () => {
  it("rejects importing an auth table through the schema re-export", async () => {
    expect(
      await violations(
        "src/generation/lint-probe.ts",
        'import { account } from "../db/schema.js";\nexport const probe = account;\n',
      ),
    ).toEqual(["no-restricted-imports"]);
  });

  it("rejects importing the invitations, kept outside RLS beside the auth tables", async () => {
    expect(
      await violations(
        "src/repos/lint-probe.ts",
        'import { orgInvitations } from "../db/schema.js";\nexport const probe = orgInvitations;\n',
      ),
    ).toEqual(["no-restricted-imports"]);
  });

  it("rejects a namespace import of the schema", async () => {
    expect(
      await violations(
        "src/repos/lint-probe.ts",
        'import * as schema from "../db/schema.js";\nexport const probe = schema;\n',
      ),
    ).toEqual(["no-restricted-imports"]);
  });

  it("rejects reaching an auth table through the relational query API", async () => {
    expect(
      await violations(
        "src/generation/lint-probe.ts",
        "declare const tx: { query: { member: { findFirst(): Promise<void> } } };\nexport const probe = tx.query.member.findFirst();\n",
      ),
    ).toEqual(["no-restricted-syntax"]);
  });

  it("still flags the outer db inside withOrgContext in feature code", async () => {
    expect(
      await violations(
        "src/repos/lint-probe.ts",
        'import { withOrgContext, type Db } from "../db/client.js";\ndeclare const db: Db;\nexport const probe = withOrgContext(db, "org", () => db.execute("select 1"));\n',
      ),
    ).toEqual(["no-restricted-syntax"]);
  });

  it("lets the auth module read its own tables", async () => {
    expect(
      await violations(
        "src/auth/lint-probe.ts",
        'import { member } from "../db/auth-schema.js";\nexport const probe = member;\n',
      ),
    ).toEqual([]);
  });

  it("exempts no folder of the HTTP layer: its middleware is feature code too", async () => {
    // orgContext, the one middleware that checks membership, sits in src/auth.
    expect(
      await violations(
        "src/http/middleware/lint-probe.ts",
        'import { member } from "../../db/auth-schema.js";\nexport const probe = member;\n',
      ),
    ).toEqual(["boundaries/dependencies", "no-restricted-imports"]);
  });
});

describe("the repo cache is never linted", () => {
  it("ignores every file under .cache, a clone's own eslint.config.js included", async () => {
    // ESLint 10 loads the config nearest each file it lints: without the global
    // "**/.cache/**" ignore, `pnpm lint` would lint cloned repositories and run their
    // eslint.config.js. A checkout sits at <cache>/<repoId>/<sha>, and a repo id is a
    // UUID, so "r" never names a real checkout.
    const checkout = join(REPO_ROOT, ".cache", "repos", "r", "a".repeat(40));
    expect(await eslint.isPathIgnored(join(checkout, "eslint.config.js"))).toBe(true);
  });
});

describe("worktrees inside the checkout are never linted", () => {
  it("ignores every file under .claude, where Claude Code keeps its worktrees", async () => {
    // A worktree under .claude/worktrees/ is a whole copy of the repository: linted from the
    // main checkout, every copy is type-checked at once and ESLint runs out of memory.
    const worktree = join(REPO_ROOT, ".claude", "worktrees", "w");
    expect(
      await eslint.isPathIgnored(join(worktree, "apps", "api-service", "src", "main.ts")),
    ).toBe(true);
  });
});

describe("the Q&A module (src/qa)", () => {
  it("reads sessions, the wiki and the checkout, never the pipeline or the API", async () => {
    expect(
      await violations(
        "src/qa/lint-probe.ts",
        'import { withOrgContext } from "../db/client.js";\n' +
          'import { createRepoCache } from "../clone/repo-cache.js";\n' +
          'import { getServingRevision } from "../wiki/store.js";\n' +
          "export const probe = [withOrgContext, createRepoCache, getServingRevision];\n",
      ),
    ).toEqual([]);
    for (const code of [
      'import { runPreflight } from "../generation/preflight.js";\nexport const probe = runPreflight;\n',
      'import { createApp } from "../http/app.js";\nexport const probe = createApp;\n',
    ]) {
      expect(await violations("src/qa/lint-probe.ts", code)).toEqual(["boundaries/dependencies"]);
    }
  });

  it("imports config.ts for its types only", async () => {
    expect(
      await violations(
        "src/qa/lint-probe.ts",
        'import type { WorkerConfig } from "../config.js";\nexport type Probe = WorkerConfig;\n',
      ),
    ).toEqual([]);
    expect(
      await violations(
        "src/qa/lint-probe.ts",
        'import { parseWorkerConfig } from "../config.js";\nexport const probe = parseWorkerConfig;\n',
      ),
    ).toEqual(["boundaries/dependencies"]);
  });
});
