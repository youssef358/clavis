import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // Once per run, in the main process: creates, grants and migrates this
    // worktree's test database (test/helpers/test-db-name.ts names it).
    globalSetup: ["./test/global-setup.ts"],
    setupFiles: ["./test/setup-env.ts"],
    // Every DB-backed suite starts by TRUNCATEing the worktree's test database,
    // so two files running at once would wipe each other's fixtures mid-run.
    // Each worktree has a database of its own, so two worktrees' runs do not.
    fileParallelism: false,
    hookTimeout: 30_000,
    testTimeout: 30_000,
  },
});
