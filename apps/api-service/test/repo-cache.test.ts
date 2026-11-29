import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { GitCommandError } from "../src/clone/git.js";
import { createRepoCache } from "../src/clone/repo-cache.js";
import { createFixtureRepo, createRepoWithHistory } from "./helpers/git-fixture.js";

let fixture: { dir: string; url: string };
let history: { dir: string; url: string; shas: string[] };
let head: string;
let older: string;
let newer: string;
const cacheRoots: string[] = [];
/**
 * Whether this machine's git makes real symlinks when nothing stops it. Git
 * for Windows usually writes core.symlinks=false into every repo it creates,
 * so a plain clone makes no link either and the hardening flag cannot be
 * observed: the symlink test would pass with or without it. There it reports
 * skipped instead of a pass that proves nothing; on Linux, CI included, it
 * runs for real.
 */
let gitMakesSymlinks: boolean;
/** Whether git-lfs is installed here; its filter is what the LFS test defuses. */
let gitLfsInstalled: boolean;

/** A fresh cache root per test, so no test sees another's checkouts, .tmp or .locks. */
function newCacheRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "clavis-cache-"));
  cacheRoots.push(root);
  return root;
}

/** Entries of a directory, or none when it was never created. */
function children(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir) : [];
}

const anonymous = () => Promise.resolve(null);

/** A getToken that counts its calls: it runs once per real clone and never on a hit. */
function countingToken(token: string | null = null) {
  const calls = { count: 0 };
  const getToken = () => {
    calls.count += 1;
    return Promise.resolve(token);
  };
  return { calls, getToken };
}

beforeAll(() => {
  fixture = createFixtureRepo();
  head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: fixture.dir, encoding: "utf8" }).trim();
  history = createRepoWithHistory([
    { "README.md": "# version one\n", "src/a.ts": "export const a = 1;\n" },
    { "README.md": "# version two\n", "docs/guide.md": "guide\n" },
  ]);
  [older, newer] = history.shas as [string, string];

  // One clone with no hardening flags at all.
  const probe = mkdtempSync(join(tmpdir(), "clavis-symlink-probe-"));
  execFileSync("git", ["clone", "--quiet", fixture.url, probe]);
  gitMakesSymlinks = lstatSync(join(probe, "escape-link")).isSymbolicLink();
  rmSync(probe, { recursive: true, force: true });

  try {
    execFileSync("git", ["lfs", "version"], { stdio: "ignore" });
    gitLfsInstalled = true;
  } catch {
    gitLfsInstalled = false;
  }
});

afterAll(() => {
  rmSync(fixture.dir, { recursive: true, force: true });
  rmSync(history.dir, { recursive: true, force: true });
  for (const root of cacheRoots) rmSync(root, { recursive: true, force: true });
});

describe("repo cache", () => {
  it("clones a repository into a path keyed by repo and commit", async () => {
    const root = newCacheRoot();
    const cache = createRepoCache({ rootDir: root });
    const path = await cache.ensureCheckout({
      repoId: "repo-1",
      commitSha: head,
      cloneUrl: fixture.url,
      getToken: anonymous,
    });
    expect(path).toBe(join(root, "repo-1", head));
    expect(readFileSync(join(path, "README.md"), "utf8")).toContain("# fixture");
  });

  it("materialises symlinks as plain files, not links", async (ctx) => {
    ctx.skip(
      !gitMakesSymlinks,
      "this machine's git makes no symlinks even without the hardening flag, " +
        "so the flag cannot be observed here; CI on Linux runs this test",
    );
    const cache = createRepoCache({ rootDir: newCacheRoot() });
    const path = await cache.ensureCheckout({
      repoId: "repo-1",
      commitSha: head,
      cloneUrl: fixture.url,
      getToken: anonymous,
    });
    const link = join(path, "escape-link");
    expect(lstatSync(link).isSymbolicLink()).toBe(false);
    expect(readFileSync(link, "utf8")).toBe("/etc/passwd");
  });

  it("checks out exactly the requested commit, not the branch head", async () => {
    const cache = createRepoCache({ rootDir: newCacheRoot() });
    const path = await cache.ensureCheckout({
      repoId: "repo-1",
      commitSha: older,
      cloneUrl: history.url,
      getToken: anonymous,
    });
    expect(readFileSync(join(path, "README.md"), "utf8")).toContain("# version one");
    expect(existsSync(join(path, "docs", "guide.md"))).toBe(false);
    expect(execFileSync("git", ["rev-parse", "HEAD"], { cwd: path, encoding: "utf8" }).trim()).toBe(
      older,
    );
  });

  it("reuses a complete checkout, even from another cache instance, without calling getToken", async () => {
    const root = newCacheRoot();
    const { calls, getToken } = countingToken();
    const request = { repoId: "repo-1", commitSha: newer, cloneUrl: history.url, getToken };
    const first = await createRepoCache({ rootDir: root }).ensureCheckout(request);
    writeFileSync(join(first, ".clavis-marker"), "x");
    const second = await createRepoCache({ rootDir: root }).ensureCheckout(request);
    expect(second).toBe(first);
    expect(existsSync(join(second, ".clavis-marker"))).toBe(true); // not re-cloned
    expect(calls.count).toBe(1);
  });

  it("marks every hit as an access", async () => {
    const root = newCacheRoot();
    const request = {
      repoId: "repo-1",
      commitSha: newer,
      cloneUrl: history.url,
      getToken: anonymous,
    };
    const clonedAt = Date.parse("2026-10-10T08:00:00.000Z");
    const readAt = Date.parse("2026-10-10T09:00:00.000Z");
    const path = await createRepoCache({ rootDir: root, now: () => clonedAt }).ensureCheckout(
      request,
    );
    const access = join(path, ".git", "clavis-access");
    expect(statSync(access).mtimeMs).toBe(clonedAt);
    await createRepoCache({ rootDir: root, now: () => readAt }).ensureCheckout(request);
    expect(statSync(access).mtimeMs).toBe(readAt);
  });

  it("clones once when concurrent callers ask for the same commit", async () => {
    const cache = createRepoCache({ rootDir: newCacheRoot() });
    const { calls, getToken } = countingToken();
    const request = { repoId: "repo-1", commitSha: newer, cloneUrl: history.url, getToken };
    const paths = await Promise.all([
      cache.ensureCheckout(request),
      cache.ensureCheckout(request),
      cache.ensureCheckout(request),
    ]);
    expect(new Set(paths).size).toBe(1);
    expect(calls.count).toBe(1);
  });

  it("shares one attempt, and its failure, among concurrent callers in one process", async () => {
    // Without the in-process sharing the lock alone would still serialise the
    // three callers, but each one that failed to find a checkout would try
    // again: a failing getToken shows the difference.
    const root = newCacheRoot();
    const cache = createRepoCache({ rootDir: root });
    const revoked = new Error("no installation covers this repository any more");
    let calls = 0;
    const request = {
      repoId: "repo-1",
      commitSha: newer,
      cloneUrl: history.url,
      getToken: () => {
        calls += 1;
        return Promise.reject(revoked);
      },
    };
    const results = await Promise.allSettled([
      cache.ensureCheckout(request),
      cache.ensureCheckout(request),
      cache.ensureCheckout(request),
    ]);
    expect(results).toEqual([
      { status: "rejected", reason: revoked },
      { status: "rejected", reason: revoked },
      { status: "rejected", reason: revoked },
    ]);
    expect(calls).toBe(1);
    expect(children(join(root, ".locks"))).toEqual([]);
  });

  it("stops waiting as soon as its own caller is cancelled, without failing the others", async () => {
    const root = newCacheRoot();
    const cache = createRepoCache({ rootDir: root });
    const cancelled = new AbortController();
    // Whichever request starts the shared clone, its caller is cancelled
    // while the clone runs.
    const getToken = () => {
      cancelled.abort();
      return Promise.resolve(null);
    };
    const request = { repoId: "repo-1", commitSha: newer, cloneUrl: history.url, getToken };
    const [cancelledCaller, otherCaller] = await Promise.allSettled([
      cache.ensureCheckout({ ...request, signal: cancelled.signal }),
      cache.ensureCheckout(request),
    ]);
    expect(cancelledCaller).toMatchObject({ status: "rejected", reason: { name: "AbortError" } });
    expect(otherCaller).toEqual({ status: "fulfilled", value: join(root, "repo-1", newer) });
    expect(readFileSync(join(root, "repo-1", newer, "README.md"), "utf8")).toContain(
      "# version two",
    );
  });

  it("stops the clone once no caller waits for it, and leaves nothing behind", async () => {
    const root = newCacheRoot();
    const cache = createRepoCache({ rootDir: root });
    const controller = new AbortController();
    await expect(
      cache.ensureCheckout({
        repoId: "repo-1",
        commitSha: newer,
        cloneUrl: history.url,
        signal: controller.signal,
        getToken: () => {
          controller.abort();
          return Promise.resolve(null);
        },
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    // The caller is released at once; the clone it no longer waits for winds
    // down just after, and must not land.
    await vi.waitFor(
      () => {
        expect(children(join(root, ".locks"))).toEqual([]);
        expect(children(join(root, ".tmp"))).toEqual([]);
      },
      { timeout: 5000 },
    );
    expect(existsSync(join(root, "repo-1", newer))).toBe(false);
  });

  it("keeps another writer's checkout when that writer's rename lands first", async () => {
    // A donor checkout of the same commit, as another process would build it.
    const donor = await createRepoCache({ rootDir: newCacheRoot() }).ensureCheckout({
      repoId: "repo-1",
      commitSha: newer,
      cloneUrl: history.url,
      getToken: anonymous,
    });
    writeFileSync(join(donor, ".winner"), "x");
    const root = newCacheRoot();
    const target = join(root, "repo-1", newer);
    const path = await createRepoCache({ rootDir: root }).ensureCheckout({
      repoId: "repo-1",
      commitSha: newer,
      cloneUrl: history.url,
      // getToken runs after the lock and the debris check, just before the
      // clone: the other writer lands its checkout at that moment, as after a
      // stale-lock takeover.
      getToken: () => {
        cpSync(donor, target, { recursive: true });
        return Promise.resolve(null);
      },
    });
    expect(path).toBe(target);
    expect(existsSync(join(target, ".winner"))).toBe(true);
    expect(children(join(root, ".tmp"))).toEqual([]);
    expect(children(join(root, ".locks"))).toEqual([]);
  });

  it("waits for another process's clone of the same commit instead of cloning it twice", async () => {
    const root = newCacheRoot();
    const { calls, getToken } = countingToken();
    const request = { repoId: "repo-1", commitSha: newer, cloneUrl: history.url, getToken };
    // Two caches on one root share nothing in memory, like the API and the
    // worker on one volume: only the lock file keeps them from cloning twice.
    const [a, b] = await Promise.all([
      createRepoCache({ rootDir: root }).ensureCheckout(request),
      createRepoCache({ rootDir: root }).ensureCheckout(request),
    ]);
    expect(a).toBe(b);
    expect(calls.count).toBe(1);
    expect(children(join(root, ".locks"))).toEqual([]);
  });

  it("takes over a lock left behind by a killed process", async () => {
    const root = newCacheRoot();
    const lock = join(root, ".locks", `repo-1__${newer}.lock`);
    mkdirSync(join(root, ".locks"), { recursive: true });
    writeFileSync(lock, "4242\n");
    const anHourAgo = new Date(Date.now() - 60 * 60 * 1000);
    utimesSync(lock, anHourAgo, anHourAgo);
    const cache = createRepoCache({ rootDir: root });
    const path = await cache.ensureCheckout({
      repoId: "repo-1",
      commitSha: newer,
      cloneUrl: history.url,
      getToken: anonymous,
    });
    expect(readFileSync(join(path, "README.md"), "utf8")).toContain("# version two");
    expect(existsSync(lock)).toBe(false);
  });

  it("gives up on a stale lock it cannot remove, instead of spinning", async () => {
    const root = newCacheRoot();
    // A directory where the lock file should be: opening it exclusively
    // fails (EEXIST) and deleting it fails too (EPERM on Windows, EISDIR on
    // Linux), like a lock file some other user owns.
    const lock = join(root, ".locks", `repo-1__${newer}.lock`);
    mkdirSync(lock, { recursive: true });
    const anHourAgo = new Date(Date.now() - 60 * 60 * 1000);
    utimesSync(lock, anHourAgo, anHourAgo);
    const { calls, getToken } = countingToken();
    const cache = createRepoCache({ rootDir: root, cloneTimeoutMs: 200 });
    await expect(
      cache.ensureCheckout({ repoId: "repo-1", commitSha: newer, cloneUrl: history.url, getToken }),
    ).rejects.toThrow(/timed out waiting for another process/);
    expect(calls.count).toBe(0);
  });

  it("treats a checkout without its meta file as debris and clones it again", async () => {
    const root = newCacheRoot();
    const target = join(root, "repo-1", newer);
    // A partial checkout at the target: .git exists, the work tree is partial,
    // and nothing says the checkout is complete.
    mkdirSync(join(target, ".git"), { recursive: true });
    writeFileSync(join(target, "half-written.txt"), "x");
    const { calls, getToken } = countingToken();
    const cache = createRepoCache({ rootDir: root });
    const path = await cache.ensureCheckout({
      repoId: "repo-1",
      commitSha: newer,
      cloneUrl: history.url,
      getToken,
    });
    expect(path).toBe(target);
    expect(existsSync(join(path, "half-written.txt"))).toBe(false);
    expect(readFileSync(join(path, "README.md"), "utf8")).toContain("# version two");
    expect(calls.count).toBe(1);
    expect(await cache.readMeta("repo-1", newer)).not.toBeNull();
  });

  it("records the checkout's size, file count and clone time", async () => {
    const cache = createRepoCache({
      rootDir: newCacheRoot(),
      now: () => Date.parse("2026-10-10T12:00:00.000Z"),
    });
    const path = await cache.ensureCheckout({
      repoId: "repo-1",
      commitSha: newer,
      cloneUrl: history.url,
      getToken: anonymous,
    });
    // Every file of the second commit, .git excluded. Sizes come from disk
    // because Git for Windows may check text out with CRLF line endings.
    const files = ["README.md", join("src", "a.ts"), join("docs", "guide.md")];
    const sizeBytes = files.reduce((sum, file) => sum + statSync(join(path, file)).size, 0);
    expect(await cache.readMeta("repo-1", newer)).toEqual({
      sizeBytes,
      fileCount: files.length,
      clonedAt: "2026-10-10T12:00:00.000Z",
    });
  });

  it("has no meta for a commit it never cloned", async () => {
    const cache = createRepoCache({ rootDir: newCacheRoot() });
    await expect(cache.readMeta("repo-1", newer)).resolves.toBeNull();
  });

  it("rejects a commit the remote does not have, and leaves nothing behind", async () => {
    const root = newCacheRoot();
    const cache = createRepoCache({ rootDir: root });
    const missing = "0123456789abcdef0123456789abcdef01234567";
    await expect(
      cache.ensureCheckout({
        repoId: "repo-1",
        commitSha: missing,
        cloneUrl: history.url,
        getToken: anonymous,
      }),
    ).rejects.toThrow(GitCommandError);
    expect(existsSync(join(root, "repo-1", missing))).toBe(false);
    expect(children(join(root, ".tmp"))).toEqual([]);
    expect(children(join(root, ".locks"))).toEqual([]);
  });

  it("refuses an object id that is not the commit it names, and leaves nothing behind", async () => {
    // An annotated tag's id: fetch accepts it and checkout peels it to the
    // tagged commit, so HEAD comes out different from the id asked for.
    const tagged = createRepoWithHistory([{ "README.md": "tagged\n" }]);
    try {
      execFileSync("git", ["-c", "tag.gpgSign=false", "tag", "-a", "-m", "v1", "v1"], {
        cwd: tagged.dir,
      });
      const tagId = execFileSync("git", ["rev-parse", "v1"], {
        cwd: tagged.dir,
        encoding: "utf8",
      }).trim();
      const root = newCacheRoot();
      const cache = createRepoCache({ rootDir: root });
      await expect(
        cache.ensureCheckout({
          repoId: "repo-1",
          commitSha: tagId,
          cloneUrl: tagged.url,
          getToken: anonymous,
        }),
      ).rejects.toThrow(/but HEAD is/);
      expect(existsSync(join(root, "repo-1", tagId))).toBe(false);
      expect(children(join(root, ".tmp"))).toEqual([]);
    } finally {
      rmSync(tagged.dir, { recursive: true, force: true });
    }
  });

  it("lets getToken's error through unchanged, and releases the lock", async () => {
    const root = newCacheRoot();
    const cache = createRepoCache({ rootDir: root });
    const revoked = new Error("no installation covers this repository any more");
    await expect(
      cache.ensureCheckout({
        repoId: "repo-1",
        commitSha: newer,
        cloneUrl: history.url,
        getToken: () => Promise.reject(revoked),
      }),
    ).rejects.toBe(revoked);
    expect(children(join(root, ".locks"))).toEqual([]);
    expect(children(join(root, ".tmp"))).toEqual([]);
  });

  it("never persists credentials in the checkout", async () => {
    const cache = createRepoCache({ rootDir: newCacheRoot() });
    const path = await cache.ensureCheckout({
      repoId: "repo-2",
      commitSha: head,
      cloneUrl: fixture.url,
      getToken: () => Promise.resolve("ghs_supersecret"),
    });
    // Every file, .git included: the token travels only through the environment.
    for (const entry of readdirSync(path, { recursive: true, withFileTypes: true })) {
      if (entry.isDirectory()) continue;
      const content = readFileSync(join(entry.parentPath, entry.name), "utf8");
      expect(content).not.toContain("ghs_supersecret");
      expect(content).not.toContain("x-access-token");
    }
  });

  it("checks Git LFS pointers out as they are instead of failing in the LFS filter", async (ctx) => {
    ctx.skip(!gitLfsInstalled, "git-lfs is not installed here, so its filter cannot run");
    const pointer =
      "version https://git-lfs.github.com/spec/v1\n" +
      "oid sha256:7e17399134d6e64e6fdae0333b7c67dead48b0527d0868bee695e2420c6e3ba2\n" +
      "size 2000\n";
    const lfs = createRepoWithHistory([
      { ".gitattributes": "*.bin filter=lfs diff=lfs merge=lfs -text\n", "model.bin": pointer },
    ]);
    const scratch = mkdtempSync(join(tmpdir(), "clavis-lfs-config-"));
    try {
      // The filter exactly as `git lfs install --system` (and Git for Windows'
      // installer) configures it, in the machine's config: runGit gives git a
      // private home, so a global config would never be read. Without
      // GIT_LFS_SKIP_SMUDGE the checkout tries to download the object and fails.
      const machineConfig = join(scratch, "gitconfig");
      writeFileSync(machineConfig, "");
      for (const [key, value] of [
        ["filter.lfs.clean", "git-lfs clean -- %f"],
        ["filter.lfs.smudge", "git-lfs smudge -- %f"],
        ["filter.lfs.process", "git-lfs filter-process"],
        ["filter.lfs.required", "true"],
      ] as const) {
        execFileSync("git", ["config", "--file", machineConfig, key, value]);
      }
      vi.stubEnv("GIT_CONFIG_SYSTEM", machineConfig);
      const cache = createRepoCache({ rootDir: newCacheRoot() });
      const path = await cache.ensureCheckout({
        repoId: "repo-1",
        commitSha: lfs.shas[0]!,
        cloneUrl: lfs.url,
        getToken: anonymous,
      });
      expect(readFileSync(join(path, "model.bin"), "utf8")).toBe(pointer);
    } finally {
      vi.unstubAllEnvs();
      rmSync(lfs.dir, { recursive: true, force: true });
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("evicts a checkout, and the next ensureCheckout clones it again", async () => {
    const root = newCacheRoot();
    const cache = createRepoCache({ rootDir: root });
    const { calls, getToken } = countingToken();
    const request = { repoId: "repo-1", commitSha: newer, cloneUrl: history.url, getToken };
    const path = await cache.ensureCheckout(request);
    await cache.evict("repo-1", newer);
    expect(existsSync(path)).toBe(false);
    expect(children(join(root, ".trash"))).toEqual([]);
    await expect(cache.readMeta("repo-1", newer)).resolves.toBeNull();
    await cache.ensureCheckout(request);
    expect(readFileSync(join(path, "README.md"), "utf8")).toContain("# version two");
    expect(calls.count).toBe(2);
  });

  it("does nothing when asked to evict a commit it does not hold", async () => {
    const cache = createRepoCache({ rootDir: newCacheRoot() });
    await expect(cache.evict("repo-1", newer)).resolves.toBeUndefined();
  });

  it("refuses a repo id or SHA that could leave its own directory", async () => {
    const cache = createRepoCache({ rootDir: newCacheRoot() });
    expect(() => cache.pathFor("../escape", newer)).toThrow(/repo id/);
    expect(() => cache.pathFor(".tmp", newer)).toThrow(/repo id/);
    await expect(
      cache.ensureCheckout({
        repoId: "repo-1",
        commitSha: newer.toUpperCase(),
        cloneUrl: history.url,
        getToken: anonymous,
      }),
    ).rejects.toThrow(/normalised/);
  });
});
