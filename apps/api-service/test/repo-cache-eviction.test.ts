import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { CACHE_LAYOUT, listCacheEntries, readLastAccess } from "../src/clone/eviction.js";
import {
  createRepoCache,
  type CheckoutRequest,
  type RepoCacheOptions,
} from "../src/clone/repo-cache.js";
import { createRepoWithHistory } from "./helpers/git-fixture.js";

// Pass-through spies: the real functions run unless a test steps in at the one
// moment a race needs — right after the sweep's listing, or at one of its two
// looks at a checkout's access marker (before the move, and in .trash after).
vi.mock("../src/clone/eviction.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/clone/eviction.js")>();
  return {
    ...real,
    listCacheEntries: vi.fn(real.listCacheEntries),
    readLastAccess: vi.fn(real.readLastAccess),
  };
});

const real = await vi.importActual<typeof import("../src/clone/eviction.js")>(
  "../src/clone/eviction.js",
);

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const T = Date.parse("2026-10-10T12:00:00.000Z");

let fixture: { dir: string; url: string; shas: string[] };
let first: string;
let second: string;
/** One real checkout per commit, copied wherever a test needs a checkout in place. */
const templates = new Map<string, { path: string; sizeBytes: number }>();
const roots: string[] = [];

function newRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "clavis-cache-eviction-"));
  roots.push(root);
  return root;
}

/** Entries of a directory, or none when it was never created. */
function children(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir) : [];
}

function requestFor(repoId: string, commitSha: string): CheckoutRequest {
  return { repoId, commitSha, cloneUrl: fixture.url, getToken: () => Promise.resolve(null) };
}

function template(commitSha: string): { path: string; sizeBytes: number } {
  const found = templates.get(commitSha);
  if (found === undefined) throw new Error(`no template checkout of ${commitSha}`);
  return found;
}

/**
 * Puts a copy of a real checkout of `commitSha` at `<root>/<repoId>/<commitSha>`,
 * last used at `usedAt`: what ensureCheckout leaves behind, without a clone per
 * checkout. The directory is dated `usedAt` too, as a real one would be: a
 * checkout never changes after it lands, so its mtime is its clone's.
 */
function plant(root: string, repoId: string, commitSha: string, usedAt: number): string {
  const path = join(root, repoId, commitSha);
  cpSync(template(commitSha).path, path, { recursive: true });
  const at = new Date(usedAt);
  utimesSync(join(path, ".git", CACHE_LAYOUT.accessFile), at, at);
  utimesSync(path, at, at);
  return path;
}

/** A directory or a lock file in one of the cache's own directories, last modified `ageMs` before T. */
function debris(root: string, dir: string, name: string, ageMs: number): void {
  const path = join(root, dir, name);
  if (dir === CACHE_LAYOUT.locksDir) {
    mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(path, "4242\n");
  } else {
    mkdirSync(join(path, ".git"), { recursive: true });
    writeFileSync(join(path, "partial.txt"), "x");
  }
  const at = new Date(T - ageMs);
  utimesSync(path, at, at);
}

beforeAll(async () => {
  fixture = createRepoWithHistory([
    { "README.md": "# cached\n", "src/main.ts": "export const main = 1;\n" },
    { "docs/guide.md": "a guide\n" },
  ]);
  [first, second] = fixture.shas as [string, string];
  const cache = createRepoCache({ rootDir: newRoot() });
  for (const commitSha of [first, second]) {
    const path = await cache.ensureCheckout(requestFor("template", commitSha));
    const meta = await cache.readMeta("template", commitSha);
    if (meta === null) throw new Error("the template checkout has no meta");
    templates.set(commitSha, { path, sizeBytes: meta.sizeBytes });
  }
});

afterEach(() => {
  vi.mocked(listCacheEntries).mockReset();
  vi.mocked(readLastAccess).mockReset();
});

afterAll(() => {
  rmSync(fixture.dir, { recursive: true, force: true });
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

describe("repo cache eviction", () => {
  it("evicts the least recently used checkout as soon as a new one takes the cache over its cap", async () => {
    const root = newRoot();
    const oldest = plant(root, "repo-a", first, T - 3 * HOUR);
    const older = plant(root, "repo-b", first, T - 2 * HOUR);
    const cache = createRepoCache({
      rootDir: root,
      now: () => T,
      maxBytes: 2 * template(first).sizeBytes,
      minIdleMs: HOUR,
    });
    // Three checkouts of one commit against a cap of two, and no explicit sweep.
    const path = await cache.ensureCheckout(requestFor("repo-c", first));
    expect(existsSync(oldest)).toBe(false);
    expect(existsSync(join(older, "README.md"))).toBe(true);
    expect(existsSync(join(path, "README.md"))).toBe(true);
    expect(children(join(root, CACHE_LAYOUT.trashDir))).toEqual([]);
  });

  it("never evicts a checkout used within minIdle, even when the cache stays over its cap", async () => {
    const root = newRoot();
    const reading = plant(root, "repo-a", first, T - 30 * MINUTE);
    const idle = plant(root, "repo-b", first, T - 2 * HOUR);
    const fresh = plant(root, "repo-c", first, T - 10 * MINUTE);
    const cache = createRepoCache({
      rootDir: root,
      now: () => T,
      maxBytes: template(first).sizeBytes,
      minIdleMs: HOUR,
    });
    await expect(cache.sweep()).resolves.toEqual({
      evicted: [{ repoId: "repo-b", commitSha: first, reason: "size" }],
      totalBytes: 2 * template(first).sizeBytes,
    });
    expect(existsSync(idle)).toBe(false);
    expect(existsSync(join(reading, "README.md"))).toBe(true);
    expect(existsSync(join(fresh, "README.md"))).toBe(true);
  });

  it("sweeps once as soon as the idle sweeper starts", async () => {
    const root = newRoot();
    const stale = plant(root, "repo-a", first, T - 8 * DAY);
    const cache = createRepoCache({ rootDir: root, now: () => T });
    const stop = cache.startIdleSweeper();
    try {
      // This call waits for the sweep the start began, then sweeps once more;
      // finding nothing left to evict shows that first sweep did it.
      await expect(cache.sweep()).resolves.toEqual({ evicted: [], totalBytes: 0 });
      expect(existsSync(stale)).toBe(false);
    } finally {
      stop();
    }
  });

  it("expires checkouts idle longer than maxIdle on the idle sweeper's timer", async () => {
    const root = newRoot();
    // Default cap and maxIdle (7 days): only the expiry can remove anything.
    const cache = createRepoCache({ rootDir: root, now: () => T, sweepIntervalMs: HOUR });
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const stop = cache.startIdleSweeper();
      expect(vi.getTimerCount()).toBe(1);
      // Out of the way first: the sweep the start began (this call waits for it).
      await cache.sweep();
      const stale = plant(root, "repo-a", first, T - 8 * DAY);
      const recent = plant(root, "repo-b", second, T - 2 * HOUR);
      vi.advanceTimersByTime(HOUR);
      // The timer has started a sweep. This call waits for it, then sweeps once
      // more; finding nothing left to evict shows the timer's sweep did it.
      await expect(cache.sweep()).resolves.toEqual({
        evicted: [],
        totalBytes: template(second).sizeBytes,
      });
      expect(existsSync(stale)).toBe(false);
      expect(existsSync(join(recent, "README.md"))).toBe(true);
      stop();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("logs an idle sweep that fails instead of letting it reject", async () => {
    const failure = new Error("EIO: i/o error, scandir");
    vi.mocked(listCacheEntries).mockRejectedValueOnce(failure);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const cache = createRepoCache({ rootDir: newRoot() });
    const stop = cache.startIdleSweeper();
    try {
      // Waits for the sweep the start began, which fails, then sweeps again.
      await expect(cache.sweep()).resolves.toEqual({ evicted: [], totalBytes: 0 });
      expect(warn).toHaveBeenCalledWith("repo cache: the idle sweep failed", failure);
    } finally {
      stop();
      warn.mockRestore();
    }
  });

  it("never keeps the process alive with the idle sweeper's timer", async () => {
    const timers = () => process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
    const cache = createRepoCache({ rootDir: newRoot() });
    const before = timers();
    const stop = cache.startIdleSweeper();
    try {
      expect(timers()).toBe(before);
    } finally {
      stop();
      // Lets the sweep the start began finish within this test.
      await cache.sweep();
    }
  });

  it("refuses limits it cannot honour", () => {
    const rootDir = newRoot();
    const refused: Array<Omit<RepoCacheOptions, "rootDir">> = [
      // Node turns a delay above 2^31 - 1 ms into 1 ms, which would sweep nonstop.
      { sweepIntervalMs: 0 },
      { sweepIntervalMs: 1.5 },
      { sweepIntervalMs: 2 ** 31 },
      // A NaN cap would evict every checkout it may; a NaN maxIdle, expire none.
      { maxBytes: Number.NaN },
      { maxBytes: -1 },
      { maxIdleMs: Number.NaN },
      { maxIdleMs: Number.POSITIVE_INFINITY },
      // Too short to spare the checkout that the sweep after its insert plans with.
      { minIdleMs: 0 },
      { minIdleMs: MINUTE - 1 },
    ];
    for (const limits of refused) {
      expect(() => createRepoCache({ rootDir, ...limits })).toThrow(RangeError);
    }
    expect(() =>
      createRepoCache({ rootDir, maxBytes: 0, minIdleMs: MINUTE, maxIdleMs: 0 }),
    ).not.toThrow();
  });

  it("purges every checkout of one repository, however recent, and leaves the others", async () => {
    const root = newRoot();
    plant(root, "repo-a", first, T);
    plant(root, "repo-a", second, T - HOUR);
    // An incomplete one goes too: purging is about whose code it is, not its state.
    mkdirSync(join(root, "repo-a", "c".repeat(40), ".git"), { recursive: true });
    const other = plant(root, "repo-b", first, T - 5 * DAY);
    const cache = createRepoCache({ rootDir: root, now: () => T });

    await cache.purgeRepo("repo-a");
    expect(children(join(root, "repo-a"))).toEqual([]);
    expect(existsSync(join(other, "README.md"))).toBe(true);
    expect(children(join(root, CACHE_LAYOUT.trashDir))).toEqual([]);

    await expect(cache.purgeRepo("repo-never-cloned")).resolves.toBeUndefined();
    await expect(cache.purgeRepo("../escape")).rejects.toThrow(/repo id/);
  });

  it("reaps .tmp, .trash and .locks debris older than the clone timeout, and only that", async () => {
    const root = newRoot();
    const lock = `repo-a__${first}.lock`;
    debris(root, CACHE_LAYOUT.tmpDir, "stale", 11 * MINUTE);
    debris(root, CACHE_LAYOUT.tmpDir, "fresh", 9 * MINUTE);
    debris(root, CACHE_LAYOUT.trashDir, "stale", 11 * MINUTE);
    debris(root, CACHE_LAYOUT.trashDir, "fresh", 9 * MINUTE);
    debris(root, CACHE_LAYOUT.locksDir, `repo-b__${first}.lock`, 11 * MINUTE);
    debris(root, CACHE_LAYOUT.locksDir, lock, 9 * MINUTE);
    const cache = createRepoCache({ rootDir: root, now: () => T, cloneTimeoutMs: 10 * MINUTE });

    await expect(cache.sweep()).resolves.toEqual({ evicted: [], totalBytes: 0 });
    expect(children(join(root, CACHE_LAYOUT.tmpDir))).toEqual(["fresh"]);
    expect(children(join(root, CACHE_LAYOUT.trashDir))).toEqual(["fresh"]);
    expect(children(join(root, CACHE_LAYOUT.locksDir))).toEqual([lock]);
  });

  it("keeps a checkout that a reader takes after the sweep has listed it", async () => {
    const root = newRoot();
    const path = plant(root, "repo-a", first, T - 2 * DAY);
    const reader = createRepoCache({ rootDir: root, now: () => T });
    vi.mocked(listCacheEntries).mockImplementationOnce(async (rootDir) => {
      const entries = await real.listCacheEntries(rootDir);
      // A page activity's ensureCheckout lands right after the listing.
      await reader.ensureCheckout(requestFor("repo-a", first));
      return entries;
    });
    const cache = createRepoCache({ rootDir: root, now: () => T, maxIdleMs: DAY });

    await expect(cache.sweep()).resolves.toEqual({
      evicted: [],
      totalBytes: template(first).sizeBytes,
    });
    expect(existsSync(join(path, "README.md"))).toBe(true);
  });

  it("puts back a checkout that a reader takes just as the sweep moves it out", async () => {
    const root = newRoot();
    const path = plant(root, "repo-a", first, T - 2 * DAY);
    const reader = createRepoCache({ rootDir: root, now: () => T });
    vi.mocked(readLastAccess).mockImplementationOnce(async (checkout) => {
      const accessed = await real.readLastAccess(checkout);
      // The reader stamps it after the sweep's last look, before the move.
      await reader.ensureCheckout(requestFor("repo-a", first));
      return accessed;
    });
    const cache = createRepoCache({ rootDir: root, now: () => T, maxIdleMs: DAY });

    await expect(cache.sweep()).resolves.toEqual({
      evicted: [],
      totalBytes: template(first).sizeBytes,
    });
    expect(existsSync(join(path, "README.md"))).toBe(true);
    expect(children(join(root, CACHE_LAYOUT.trashDir))).toEqual([]);
  });

  it("puts back a checkout a reader took, even while another process sweeps the cache", async () => {
    const root = newRoot();
    const path = plant(root, "repo-a", first, T - 2 * DAY);
    const reader = createRepoCache({ rootDir: root, now: () => T });
    // The API and the worker on one volume: two caches on one root.
    const otherProcess = createRepoCache({ rootDir: root, now: () => T, maxIdleMs: DAY });
    vi.mocked(readLastAccess)
      .mockImplementationOnce(async (checkout) => {
        const accessed = await real.readLastAccess(checkout);
        // The reader stamps it after the sweep's last look, before the move.
        await reader.ensureCheckout(requestFor("repo-a", first));
        return accessed;
      })
      .mockImplementationOnce(async (checkout) => {
        // While the checkout waits in .trash for the second look, the other
        // process sweeps, and reaps whatever in .trash it takes for debris.
        await otherProcess.sweep();
        return await real.readLastAccess(checkout);
      });
    const cache = createRepoCache({ rootDir: root, now: () => T, maxIdleMs: DAY });

    await expect(cache.sweep()).resolves.toEqual({
      evicted: [],
      totalBytes: template(first).sizeBytes,
    });
    expect(existsSync(join(path, "README.md"))).toBe(true);
    expect(children(join(root, CACHE_LAYOUT.trashDir))).toEqual([]);
  });

  it("answers a sweep requested during another with one more sweep after it", async () => {
    const root = newRoot();
    plant(root, "repo-a", first, T - 2 * HOUR);
    let clock = T;
    const cache = createRepoCache({ rootDir: root, now: () => clock, maxIdleMs: 3 * HOUR });

    const running = cache.sweep();
    // Once the running sweep is over, the checkout is past maxIdle.
    void running.then(() => {
      clock = T + 2 * HOUR;
    });
    const requested = cache.sweep();

    await expect(running).resolves.toEqual({ evicted: [], totalBytes: template(first).sizeBytes });
    await expect(requested).resolves.toEqual({
      evicted: [{ repoId: "repo-a", commitSha: first, reason: "idle" }],
      totalBytes: 0,
    });
  });

  it("never fails a checkout because the sweep after it failed", async () => {
    const failure = new Error("EIO: i/o error, scandir");
    vi.mocked(listCacheEntries).mockRejectedValueOnce(failure);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const path = await createRepoCache({ rootDir: newRoot() }).ensureCheckout(
        requestFor("repo-a", first),
      );
      expect(existsSync(join(path, "README.md"))).toBe(true);
      expect(warn).toHaveBeenCalledWith(
        "repo cache: the sweep after a new checkout failed",
        failure,
      );
    } finally {
      warn.mockRestore();
    }
  });
});
