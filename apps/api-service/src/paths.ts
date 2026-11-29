import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The monorepo root: apps/api-service/src/paths.ts -> three levels up.
 *
 * Paths a process reads from its environment resolve against this, never
 * against the working directory: `dev:api`, `dev:worker`, Vitest and a
 * production supervisor each start in a different directory, so a relative
 * REPO_CACHE_DIR resolved against `process.cwd()` gave each process its own
 * cache. The `.env` that load-env.ts reads lives here too.
 */
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
