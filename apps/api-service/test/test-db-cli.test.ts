import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { testDatabase } from "./helpers/test-db-name.js";

const execFileAsync = promisify(execFile);

const API_ROOT = fileURLToPath(new URL("..", import.meta.url));

/** Runs the command line the way test:db:name and test:db:drop do: tsx, from apps/api-service. */
async function cli(
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ["--import", "tsx", "test/test-db-cli.ts", ...args],
      { cwd: API_ROOT, env, timeout: 60_000 },
    );
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string };
    return { code: failed.code ?? -1, stdout: failed.stdout ?? "", stderr: failed.stderr ?? "" };
  }
}

describe("test/test-db-cli.ts", () => {
  it("name prints the worktree's test database, the one the tests use", async () => {
    const result = await cli(["name"]);

    expect(result).toEqual({ code: 0, stdout: `${testDatabase().name}\n`, stderr: "" });
  });

  it("drop refuses a database that is not a test database, before connecting", async () => {
    // Port 1 refuses every connection: the refusal comes before any attempt.
    const result = await cli(["drop"], {
      ...process.env,
      DATABASE_URL_TEST: "postgres://app_user:app_user@127.0.0.1:1/clavis",
      DATABASE_URL_TEST_MIGRATIONS: "postgres://postgres:postgres@127.0.0.1:1/clavis",
    });

    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/the test URLs name "clavis"/);
    expect(result.stderr).not.toMatch(/ECONNREFUSED/);
  });

  it("answers any other command with its usage", async () => {
    const result = await cli(["list"]);

    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/^usage: tsx test\/test-db-cli\.ts name \| drop$/m);
  });
});
