import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe("the API entrypoint (src/http/server.ts)", () => {
  it("boots under tsx and stops on SIGTERM with exit code 0", async (ctx) => {
    // Nothing is dialled at boot: the pool and Temporal's connection are both lazy.
    const port = 30_000 + Math.floor(Math.random() * 20_000);
    const child = spawn(process.execPath, ["--import", "tsx", "src/http/server.ts"], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: { ...process.env, PORT: String(port), TEMPORAL_ADDRESS: "127.0.0.1:1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
    // Not a `finally`: Vitest abandons a test that times out, so its finally never runs.
    ctx.onTestFinished(async () => {
      child.kill("SIGKILL");
      await exited;
    });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));

    await expect
      .poll(() => output, { timeout: 45_000, interval: 200 })
      .toMatch(new RegExp(`api-service listening on http://localhost:${port}`));
    const health = await fetch(`http://127.0.0.1:${port}/health`);
    expect(await health.json()).toEqual({ status: "ok" });
    ctx.skip(
      process.platform === "win32",
      "Windows cannot deliver SIGTERM to a child process — kill() ends it outright — so " +
        "the stop cannot be observed here; CI on Linux runs it",
    );
    child.kill("SIGTERM");
    expect(await exited).toBe(0);
    expect(output).toMatch(/api: SIGTERM received, stopping/);
    expect(output).toMatch(/api: stopped/);
  }, 90_000);
});
