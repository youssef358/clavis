// One-off: reduces a database from before migration 0017 to one Organization per account,
// which that migration's unique index on member.user_id needs: stop the services, run this,
// then migrate. For each account in several Organizations, name the one it keeps with
// --keep <userId>=<orgId>; every other is deleted when the account is its last member (with
// everything it holds: its Workspace, private wikis, chats, LLM Configuration, GitHub App links,
// runs and notifications; the repositories and their public wikis stay) and left otherwise (the
// account's chats and notifications there go, and when the account was the only owner or
// admin, the member who joined first becomes its owner).
//
//   pnpm --filter @clavis/api-service org:keep-one                                  # who chooses
//   pnpm --filter @clavis/api-service org:keep-one --keep <userId>=<orgId> …        # a dry run
//   pnpm --filter @clavis/api-service org:keep-one --keep <userId>=<orgId> … --apply
//
// The dry run, the default, names the database, what each account keeps and exactly what goes,
// and changes nothing. --apply does it in one transaction: it locks the member table, reads and
// plans again, prints that plan and carries it out; all of it commits, or nothing does. Either
// lists the Organizations left with members but no owner or admin, which 0017 also refuses.
// Before --apply, take a backup of the database with pg_dump: it is the only way back.
//
// The services must be stopped: the transaction waits at most 10 seconds (LOCK_TIMEOUT) for a
// lock another connection holds, then fails and changes nothing.
//
// It refuses to delete an Organization with a Generation running: a run row still `running`
// within the run timeout (an older one belongs to an execution Temporal has ended). A
// Generation queued in Temporal with no run row yet is not seen: once the worker restarts, its
// writes fail on the deleted Organization's foreign key.
//
// It connects as the migrations do (DATABASE_URL_MIGRATIONS, the tables' owner).
import { parseArgs } from "node:util";
import { sql } from "drizzle-orm";
import { ZodError } from "zod";
import { loadEnv } from "../src/load-env.js";

loadEnv();

// Dynamic imports: loadEnv() must run before any module reads process.env at import time, and
// static imports would run first.
const { parseMigrateConfig } = await import("../src/config.js");
const { createDb } = await import("../src/db/client.js");
const { RUN_TIMED_OUT_AFTER_MS } = await import("../src/generation/runs.js");
const { applyKeepOne, describeKeepOne, parseKeep, planKeepOne, readKeepOne, summarizeKeepOne } =
  await import("../src/auth/keep-one.js");

const USAGE = [
  "usage: pnpm --filter @clavis/api-service org:keep-one [--keep <userId>=<orgId> …] [--apply]",
  "  (no --keep)               names each account in several Organizations, and its choices",
  "  --keep <userId>=<orgId>   the Organization that account keeps; one for each such account",
  "  --apply                   does it, in one transaction; without it, a dry run",
].join("\n");

/** How long the transaction waits for a lock another connection holds before it fails. */
const LOCK_TIMEOUT = "10s";

/** The database a connection URL names, as host:port/name, without its credentials. */
function databaseOf(url: string): string {
  const parsed = new URL(url);
  return `${parsed.hostname}:${parsed.port || "5432"}${parsed.pathname}`;
}

/** Whether the transaction that applies the plan has committed. */
let committed = false;

async function main(): Promise<number> {
  let values: { keep: string[]; apply: boolean; help: boolean };
  try {
    ({ values } = parseArgs({
      options: {
        keep: { type: "string", multiple: true, default: [] },
        apply: { type: "boolean", default: false },
        help: { type: "boolean", default: false },
      },
    }));
  } catch (error) {
    console.error(`keep-one: ${error instanceof Error ? error.message : "unreadable arguments"}`);
    console.error(USAGE);
    return 1;
  }
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  const { keep, problems } = parseKeep(values.keep);
  if (problems.length > 0) {
    for (const problem of problems) console.error(`keep-one: ${problem}`);
    console.error(USAGE);
    return 1;
  }

  const { migrationsUrl } = parseMigrateConfig(process.env);
  console.log(`keep-one: database ${databaseOf(migrationsUrl)}`);
  const { db, close } = createDb(migrationsUrl);
  try {
    const plan = await db.transaction(
      async (tx) => {
        // Before readKeepOne's lock on the member table: a service still connected and holding
        // a lock makes it fail after LOCK_TIMEOUT instead of waiting without end.
        await tx.execute(sql.raw(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`));
        const found = await readKeepOne(tx, { runTimedOutAfterMs: RUN_TIMED_OUT_AFTER_MS });
        const planned = planKeepOne(found, keep);
        if (!planned.ok) return planned;
        for (const line of describeKeepOne(planned)) console.log(`keep-one: ${line}`);
        if (values.apply && planned.choices.length > 0) await applyKeepOne(tx, planned);
        return planned;
      },
      // The dry run reads as --apply does, in a transaction that cannot write.
      { isolationLevel: "repeatable read", accessMode: values.apply ? "read write" : "read only" },
    );
    if (!plan.ok) {
      for (const problem of plan.problems) console.error(`keep-one: ${problem}`);
      console.error("keep-one: nothing changed.");
      return 1;
    }
    const then =
      plan.headless.length === 0
        ? "migrate now."
        : "give each Organization named above an owner or admin, then migrate.";
    if (plan.choices.length === 0) {
      console.log(`keep-one: no account belongs to several Organizations; ${then}`);
      return 0;
    }
    if (!values.apply) {
      console.log(
        `keep-one: a dry run, nothing changed (it would be: ${summarizeKeepOne(plan)}). ` +
          "Run it again with --apply to do it.",
      );
      return 0;
    }
    committed = true;
    console.log(`keep-one: done, in one transaction: ${summarizeKeepOne(plan)}; ${then}`);
    return 0;
  } finally {
    await close();
  }
}

/** Why it failed, in one line, without a failed query's text or any variable's value. */
function reasonOf(error: unknown): string {
  if (error instanceof ZodError) {
    return error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ");
  }
  const reason = error instanceof Error && error.cause instanceof Error ? error.cause : error;
  return reason instanceof Error ? reason.message : "a non-Error value was thrown";
}

/** Whether it failed waiting for a lock another connection holds (Postgres's lock_not_available). */
function lockTimedOut(error: unknown): boolean {
  const reason = error instanceof Error && error.cause instanceof Error ? error.cause : error;
  return (reason as { code?: unknown } | null)?.code === "55P03";
}

// Every change is made in the one transaction, which rolls back when anything in it fails.
try {
  process.exitCode = await main();
} catch (error) {
  const hint = lockTimedOut(error)
    ? " Another connection holds a lock on the tables: stop the services, then run this again."
    : "";
  console.error(
    committed
      ? `keep-one: the changes committed, then it failed: ${reasonOf(error)}`
      : `keep-one: failed: ${reasonOf(error)}. Nothing changed.${hint}`,
  );
  process.exitCode = 1;
}
