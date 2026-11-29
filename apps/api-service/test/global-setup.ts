import { prepareTestDatabase, refusedConnection } from "./helpers/test-db.js";
import { testDatabase } from "./helpers/test-db-name.js";

/**
 * Vitest's globalSetup: once per run, in the main process, before the first test file. Makes this
 * worktree's test database ready (created when missing, app_user's grants, every migration), so
 * the DB-backed files only connect to it. Test files run one at a time inside a worktree
 * (vitest.config.ts); each worktree has its own database, so two worktrees' runs never meet.
 */
export default async function setup(): Promise<void> {
  await setupTestDatabase(process.env);
}

/**
 * The global setup for `env`. When Postgres refuses the connection it says so and lets the run go
 * on: the files that need no database still run, and the others fail on their first query.
 */
export async function setupTestDatabase(env: NodeJS.ProcessEnv): Promise<void> {
  const database = testDatabase(env);
  try {
    const created = await prepareTestDatabase(database.ownerUrl);
    console.log(`test database ${database.name}: ${created ? "created, " : ""}migrated`);
  } catch (error) {
    if (!refusedConnection(error)) throw error;
    console.warn(
      `test database ${database.name}: Postgres refused the connection, so the files that ` +
        "need a database will fail (start it with `docker compose up -d` from the main checkout)",
    );
  }
}
