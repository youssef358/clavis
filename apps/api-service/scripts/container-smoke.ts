// Checks, inside the api-service image, what the worker needs from the operating system and
// cannot get from package.json: a non-root user, git, ripgrep's Linux binary, Temporal's native
// bridge, the Mermaid validator (jsdom in a worker thread) and a writable repo cache. CI's images
// job runs it; by hand:
//
//   docker run --rm --read-only --tmpfs /tmp -v clavis-smoke-cache:/repo-cache \
//     clavis/api-service:local node --import tsx scripts/container-smoke.ts
//
// Every check runs, each prints one line, and the exit code is 1 when any failed. It reads no
// configuration but REPO_CACHE_DIR, and opens no database or network connection.
import { isAbsolute, join } from "node:path";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { loadEnv } from "../src/load-env.js";

loadEnv();

// Dynamic imports: loadEnv() must run before any module reads process.env at import time.
const { runGit } = await import("../src/clone/git.js");
const { runRipgrep } = await import("../src/tools/ripgrep.js");
const { createMermaidValidator } = await import("../src/generation/mermaid/validator.js");

type Check = () => Promise<string>;

/**
 * The worker runs as a user that owns nothing but its cache, so a hostile repository cannot
 * write outside it.
 */
const nonRoot: Check = () => {
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error("no POSIX user id: this check runs inside the image");
  if (uid === 0) throw new Error("running as root");
  return Promise.resolve(`uid ${uid}, gid ${process.getgid?.() ?? "unknown"}`);
};

/** Through runGit, with its fixed safety flags and an environment isolated from the machine. */
const git: Check = async () => (await runGit(["--version"])).stdout.trim();

/** Through runRipgrep: the platform binary pnpm installed inside Linux. */
const ripgrep: Check = async () => {
  const dir = await mkdtemp(join(tmpdir(), "clavis-smoke-rg-"));
  try {
    await writeFile(join(dir, "needle.txt"), "hay\nclavis smoke needle\n");
    const result = await runRipgrep(dir, ["--line-number", "--", "smoke needle"], {
      maxBytes: 4096,
      timeoutMs: 10_000,
    });
    const line = result.stdout.trim();
    if (result.exitCode !== 0 || line !== "./needle.txt:2:clavis smoke needle") {
      throw new Error(`rg exited ${result.exitCode} with ${JSON.stringify(line)}`);
    }
    return line;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

/** Temporal's worker runs on a Rust core: loading it proves the prebuilt Linux binary fits. */
const temporal: Check = async () => {
  const { Runtime } = await import("@temporalio/worker");
  if (typeof Runtime.install !== "function") throw new Error("@temporalio/worker has no Runtime");
  return `native bridge loaded (${process.platform}-${process.arch})`;
};

/** The validator boots only once every canary parses; then it must accept a labelled diagram. */
const mermaid: Check = async () => {
  const validator = await createMermaidValidator();
  try {
    const verdict = await validator.validate("flowchart TD\n  A[Smoke test] -->|labelled| B[Done]");
    if (!verdict.ok || verdict.diagramType !== "flowchart-v2") {
      throw new Error(`the canary flowchart was refused: ${JSON.stringify(verdict)}`);
    }
    return `canaries passed; a labelled flowchart parses as ${verdict.diagramType}`;
  } finally {
    await validator.close();
  }
};

/**
 * The repo cache is the only path the worker writes outside /tmp. A new named volume mounted
 * there starts as a copy of the image's directory, owner included; a directory the image's user
 * does not own (a host bind mount, a volume first created elsewhere) fails here.
 */
const repoCache: Check = async () => {
  const root = process.env.REPO_CACHE_DIR;
  if (!root || !isAbsolute(root)) throw new Error("REPO_CACHE_DIR must be an absolute path");
  // A dot-directory: the cache's sweeps never take one for a checkout.
  const probe = await mkdtemp(join(root, ".smoke-"));
  try {
    await writeFile(join(probe, "probe"), "ok");
  } finally {
    await rm(probe, { recursive: true, force: true });
  }
  return `${root} is writable`;
};

const CHECKS: Array<[string, Check]> = [
  ["non-root", nonRoot],
  ["git", git],
  ["ripgrep", ripgrep],
  ["temporal", temporal],
  ["mermaid", mermaid],
  ["repo cache", repoCache],
];

let failed = 0;
for (const [name, check] of CHECKS) {
  try {
    console.log(`ok   ${name}: ${await check()}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
console.log(failed === 0 ? "smoke: all checks passed" : `smoke: ${failed} check(s) failed`);
process.exitCode = failed === 0 ? 0 : 1;
