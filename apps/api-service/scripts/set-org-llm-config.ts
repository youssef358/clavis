// Dev script: stores an Organization's LLM Configuration (BYOK) from the command line. The API
// key is sealed under MASTER_KEY before it reaches the DB.
//
//   read -rs CLAVIS_ORG_LLM_API_KEY && export CLAVIS_ORG_LLM_API_KEY   # paste, then Enter
//   pnpm --filter @clavis/api-service llm:set-org-config <orgId> <model>
//   unset CLAVIS_ORG_LLM_API_KEY
//
// or pipe it from a variable or a password manager:
//
//   printf %s "$KEY" | pnpm --filter @clavis/api-service llm:set-org-config <orgId> <model>
//
// The key is read from CLAVIS_ORG_LLM_API_KEY or stdin, never from argv: arguments land
// in shell history and are visible to every user in the process list. For the same
// reason, never type the key inline (`CLAVIS_ORG_LLM_API_KEY=sk-… pnpm …`).
import { text } from "node:stream/consumers";
import { loadEnv } from "../src/load-env.js";

loadEnv();

// Dynamic imports: loadEnv() must run before any module reads process.env at import time.
const { parseLlmAdminConfig } = await import("../src/config.js");
const { createDb } = await import("../src/db/client.js");
const { saveOrgLlmConfig, LLM_PROVIDER } = await import("../src/llm/org-config.js");

const USAGE =
  "Usage: pnpm --filter @clavis/api-service llm:set-org-config <orgId> <model>\n" +
  "  Pass the OpenRouter API key in CLAVIS_ORG_LLM_API_KEY or on stdin, never as an argument.\n" +
  "  Example model: qwen/qwen3-235b-a22b-2507";

async function readApiKey(): Promise<string> {
  const fromEnv = process.env.CLAVIS_ORG_LLM_API_KEY;
  if (fromEnv !== undefined && fromEnv.trim() !== "") return fromEnv;
  if (process.stdin.isTTY) {
    throw new Error("No API key: set CLAVIS_ORG_LLM_API_KEY or pipe the key on stdin.");
  }
  return text(process.stdin);
}

async function main(): Promise<number> {
  const [orgId, model, ...extra] = process.argv.slice(2);
  if (!orgId || !model || extra.length > 0) {
    console.error(USAGE);
    return 2;
  }

  const apiKey = await readApiKey();
  const config = parseLlmAdminConfig(process.env);
  const { db, close } = createDb(config.databaseUrl);
  try {
    await saveOrgLlmConfig(db, config.masterKey, { orgId, model, apiKey });
  } finally {
    await close();
  }
  // Never echo the key, not even part of it.
  console.log(`Stored the LLM Configuration of ${orgId}: ${LLM_PROVIDER} / ${model.trim()}.`);
  return 0;
}

/** Why the save failed, without the failed query's text: its parameters include the sealed key. */
function reasonOf(error: unknown): string {
  // A failed query's own message embeds its parameters; the database's reason — e.g.
  // the organization does not exist — is on `cause`.
  const reason = error instanceof Error && error.cause instanceof Error ? error.cause : error;
  // A refused connection is an AggregateError with an empty message and one error per
  // address tried (::1, 127.0.0.1).
  if (reason instanceof AggregateError && reason.message === "") {
    return reason.errors
      .map((inner: unknown) => (inner instanceof Error ? inner.message : "unknown error"))
      .join("; ");
  }
  return reason instanceof Error ? reason.message : "a non-Error value was thrown";
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(`Could not store the LLM Configuration: ${reasonOf(error)}`);
  process.exitCode = 1;
}
