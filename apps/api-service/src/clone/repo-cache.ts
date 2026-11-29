import { randomUUID } from "node:crypto";
import {
  lstat,
  lutimes,
  mkdir,
  open,
  readdir,
  rename,
  rm,
  stat,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { normalizeCommitSha } from "../wiki/identity.js";
import {
  CACHE_LAYOUT,
  listCacheEntries,
  planEviction,
  readCheckoutMeta,
  readLastAccess,
  type CacheEntry,
  type SweepResult,
} from "./eviction.js";
import { runGit } from "./git.js";

export { CACHE_LAYOUT };

export interface CheckoutRequest {
  repoId: string;
  /** Must already be normalised (normalizeCommitSha): it names the directory. */
  commitSha: string;
  cloneUrl: string;
  /** Called only on a cache miss, so a private re-clone mints a token only when it must. */
  getToken: () => Promise<string | null>;
  /** Kills git when aborted: pass the activity's cancellation signal. */
  signal?: AbortSignal;
}

export interface CheckoutMeta {
  sizeBytes: number;
  fileCount: number;
  clonedAt: string;
}

export interface RepoCache {
  /** The absolute path of a complete checkout of exactly `commitSha`, cloned on a miss. */
  ensureCheckout(request: CheckoutRequest): Promise<string>;
  readMeta(repoId: string, commitSha: string): Promise<CheckoutMeta | null>;
  pathFor(repoId: string, commitSha: string): string;
  /** Renames the checkout into .trash, then deletes it asynchronously. */
  evict(repoId: string, commitSha: string): Promise<void>;
  /**
   * Removes every checkout of one repository however recently it was used,
   * incomplete ones included. Preflight calls it when the source has become
   * unavailable to the Organization (a revoked grant, a deleted repository),
   * and when a public repository has just turned private: the cache must not
   * keep source code that its readers may no longer read. An Organization
   * that still can simply clones it again.
   */
  purgeRepo(repoId: string): Promise<void>;
  /** One eviction pass; ensureCheckout also runs one after every new checkout. */
  sweep(): Promise<SweepResult>;
  /**
   * Runs sweep() at once, then every sweepIntervalMs on a timer that never
   * keeps the process alive. Returns stop(), which ends the timer.
   */
  startIdleSweeper(): () => void;
}

export interface RepoCacheOptions {
  rootDir: string;
  /**
   * Cap on the checkouts' total work-tree size (CheckoutMeta.sizeBytes), enforced
   * after each new checkout. Default 20 GiB. Each checkout's .git (one shallow
   * pack) and any clone in flight come on top, so leave the disk some headroom.
   */
  maxBytes?: number;
  /**
   * A checkout used more recently than this is never evicted. Default 60
   * minutes, at least 1 minute. Keep it above the longest time a reader uses a
   * checkout after its last ensureCheckout.
   */
  minIdleMs?: number;
  /** A checkout unused for longer than this goes at the next sweep. Default 7 days. */
  maxIdleMs?: number;
  /** How often startIdleSweeper sweeps. Default 1 hour. */
  sweepIntervalMs?: number;
  /** Upper bound for one clone; a lock or debris older than this is stale. Default 10 minutes. */
  cloneTimeoutMs?: number;
  /** Injectable clock for tests: stamps the access marker, clonedAt, and judges every age. */
  now?: () => number;
}

const DEFAULT_CLONE_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_MAX_BYTES = 20 * 1024 * 1024 * 1024;
const DEFAULT_MIN_IDLE_MS = 60 * 60 * 1000;
const DEFAULT_MAX_IDLE_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_SWEEP_INTERVAL_MS = 60 * 60 * 1000;
/** setInterval turns any longer delay into 1 ms (a TimeoutOverflowWarning), sweeping nonstop. */
const MAX_TIMER_MS = 2 ** 31 - 1;
/**
 * minIdleMs is all that keeps a sweep off a checkout in use, and that includes
 * the one ensureCheckout just landed: the sweep after the insert plans with it,
 * stamped only a listing (and maybe a running sweep) earlier. A millisecond or
 * two would not cover that, so the cache refuses anything under one minute.
 * That floor is the cache's own, low enough for tests that drive it with an
 * injected clock. A deployment gets more: config.ts requires
 * REPO_CACHE_MIN_IDLE_MINUTES to be at least 20, longer than a page activity's
 * 15 minutes, because a reader is safe only while its checkout is that fresh.
 */
const MIN_IDLE_FLOOR_MS = 60 * 1000;
const LOCK_POLL_MS = 250;
const LSTAT_BATCH = 256;
const SAFE_REPO_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

function errnoCode(error: unknown): string | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
}

function assertSafeRepoId(repoId: string): void {
  if (!SAFE_REPO_ID.test(repoId)) {
    throw new Error(`not a cache-safe repo id: ${JSON.stringify(repoId)}`);
  }
}

/** rm that never throws: whatever it leaves in .tmp or .trash is debris the eviction sweep reaps. */
async function removeQuietly(path: string): Promise<void> {
  try {
    await rm(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch {
    // reaped later
  }
}

/**
 * Sizes a checkout once, at clone time. Checkouts never change afterwards (the
 * agent tools are read-only), so the eviction sweep and the post-clone
 * Guardrails read this figure instead of walking the tree again.
 * `.git` is left out: it is one shallow pack plus the cache's own markers.
 */
async function measureWorkTree(root: string): Promise<{ sizeBytes: number; fileCount: number }> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const files = entries
    .filter((entry) => !entry.isDirectory())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => {
      const rel = relative(root, path);
      return rel !== ".git" && !rel.startsWith(`.git${sep}`);
    });
  let sizeBytes = 0;
  for (let start = 0; start < files.length; start += LSTAT_BATCH) {
    const stats = await Promise.all(files.slice(start, start + LSTAT_BATCH).map((f) => lstat(f)));
    for (const { size } of stats) sizeBytes += size;
  }
  return { sizeBytes, fileCount: files.length };
}

/**
 * Settles as `work` does, or rejects with the signal's reason as soon as it
 * aborts, whichever comes first. Only the waiting stops: `work` runs on.
 */
function abortable<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return work;
  return new Promise<T>((resolve, reject) => {
    // The reason is an Error in practice: a DOMException from abort(), or
    // Temporal's CancelledFailure.
    const stop = () => reject(signal.reason as Error);
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

/**
 * The cache of exact-commit checkouts at `<rootDir>/<repoId>/<commitSha>/`,
 * shared by every process that mounts the same directory.
 *
 * A checkout is complete only once `.git/clavis-meta.json` exists, and it only
 * ever appears whole: it is built in `.tmp/<uuid>` and renamed into place, so a
 * directory git is still writing — or one a killed process left behind — is
 * never served. (git creates `.git` long before the work tree, so a `.git`
 * directory alone does not mean the checkout is done.)
 *
 * It fetches the commit itself, never a branch: `git fetch --depth 1 <sha>`
 * into an empty repository, then `rev-parse HEAD` must equal the SHA, so a push
 * between preflight and clone cannot file a newer commit under an older name.
 *
 * Concurrent misses for one commit clone once. Inside a process they share one
 * clone (a page fan-out on a cold host would otherwise start one full clone per
 * page), which runs until it finishes or no caller is left waiting for it: a
 * caller whose signal aborts stops waiting at once, without failing the others.
 * Across processes an exclusive lock file makes the others wait for the
 * winner's checkout. The lock saves work, it does not provide correctness: a
 * stale-lock takeover can let two clones run, and then the rename decides —
 * the loser sees the winner's complete checkout and throws its own away.
 *
 * Every hit stamps `.git/clavis-access` (its mtime is the last access the
 * eviction sweep goes by), and the stamp comes first: if the checkout was
 * evicted a moment ago the stamp fails, and that is a miss.
 *
 * Eviction needs no scheduler: each process keeps the disk it writes to in
 * check, whether the directory is shared (the API and the worker on one volume)
 * or per host (scale-out). Right after this process lands a new checkout,
 * sweep() evicts the least recently used checkouts until the cache is back
 * under maxBytes, sparing anything used within minIdleMs.
 * startIdleSweeper() runs the same sweep on a timer, which also expires
 * checkouts unused for longer than maxIdleMs. purgeRepo() drops one
 * repository's checkouts on demand.
 */
export function createRepoCache(opts: RepoCacheOptions): RepoCache {
  const root = resolve(opts.rootDir);
  const cloneTimeoutMs = opts.cloneTimeoutMs ?? DEFAULT_CLONE_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const minIdleMs = opts.minIdleMs ?? DEFAULT_MIN_IDLE_MS;
  const maxIdleMs = opts.maxIdleMs ?? DEFAULT_MAX_IDLE_MS;
  const sweepIntervalMs = opts.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS;
  const now = opts.now ?? Date.now;
  const inFlight = new Map<string, Promise<string>>();
  let sweepRunning: Promise<SweepResult> | null = null;
  let sweepQueued: Promise<SweepResult> | null = null;

  if (!Number.isInteger(sweepIntervalMs) || sweepIntervalMs < 1 || sweepIntervalMs > MAX_TIMER_MS) {
    throw new RangeError(
      `sweepIntervalMs must be a whole number of milliseconds from 1 to ${MAX_TIMER_MS}: ${sweepIntervalMs}`,
    );
  }
  // planEviction compares these as they are: a NaN cap would evict every
  // checkout it may, and a NaN maxIdleMs would never expire any.
  for (const [name, value, least] of [
    ["maxBytes", maxBytes, 0],
    ["minIdleMs", minIdleMs, MIN_IDLE_FLOOR_MS],
    ["maxIdleMs", maxIdleMs, 0],
  ] as const) {
    if (!Number.isFinite(value) || value < least) {
      throw new RangeError(`${name} must be a finite number of at least ${least}: ${value}`);
    }
  }

  const pathFor = (repoId: string, commitSha: string): string => {
    assertSafeRepoId(repoId);
    if (normalizeCommitSha(commitSha) !== commitSha) {
      throw new Error(`commit SHA must be normalised before it reaches the cache: ${commitSha}`);
    }
    return join(root, repoId, commitSha);
  };

  /** Stamps the access marker; true only for a complete checkout. */
  async function touchIfComplete(checkout: string): Promise<boolean> {
    const at = new Date(now());
    try {
      await utimes(join(checkout, ".git", CACHE_LAYOUT.accessFile), at, at);
    } catch (error) {
      const code = errnoCode(error);
      if (code === "ENOENT" || code === "ENOTDIR") return false;
      throw error;
    }
    return (await readCheckoutMeta(checkout)) !== null;
  }

  /**
   * Moves a directory out of the cache's namespace in one rename, to a new
   * .trash entry, and returns where it went; null when it stays. Gone already
   * is fine. EPERM/EBUSY is Windows refusing to move a directory with an open
   * file: the directory stays, and a later eviction tries again.
   *
   * The directory is dated now just before the move, so a .trash entry's age
   * is its time in .trash. Every process sharing the root reaps .trash by that
   * age (reapDebris), and a sweep may still put a checkout back from .trash
   * for a reader: still dated by its clone, the checkout would look like
   * days-old debris to another process's sweep, which would delete it at once.
   * lutimes, because nothing here follows a link out of the cache.
   */
  async function moveToTrash(path: string): Promise<string | null> {
    const trash = join(root, CACHE_LAYOUT.trashDir, randomUUID());
    await mkdir(dirname(trash), { recursive: true });
    const at = new Date(now());
    try {
      await lutimes(path, at, at);
      await rename(path, trash);
    } catch (error) {
      const code = errnoCode(error);
      if (code === "ENOENT" || code === "EPERM" || code === "EBUSY") return null;
      throw error;
    }
    return trash;
  }

  /** Moves a directory out of the cache, then deletes it: no reader ever sees it half-deleted. */
  async function discard(path: string): Promise<void> {
    const trash = await moveToTrash(path);
    if (trash !== null) await removeQuietly(trash);
  }

  /** Whether a reader has stamped this checkout since `lastAccessMs`. */
  async function touchedSince(checkout: string, lastAccessMs: number): Promise<boolean> {
    const accessed = await readLastAccess(checkout);
    return accessed !== null && accessed > lastAccessMs;
  }

  /**
   * Moves a checkout the plan chose into .trash, unless a reader has used it
   * since the listing. A reader stamps the access marker before it trusts a
   * hit, so the marker is read twice: before the move (stamped since the
   * listing: leave it), and after it, in .trash, where the marker travelled
   * with the checkout (stamped in the instant between that look and the move:
   * put it back). A stamp that comes after the move finds no marker, which the
   * reader takes as a miss, so it clones again instead of reading a checkout
   * being deleted. Only between the move and the put-back, an instant, is the
   * path missing: a reader reading that very instant gets ENOENT once.
   * Returns where the checkout went, or null if it stays.
   */
  async function moveOutUnlessTouched(entry: CacheEntry): Promise<string | null> {
    if (await touchedSince(entry.path, entry.lastAccessMs)) return null;
    const trash = await moveToTrash(entry.path);
    if (trash === null) return null;
    if (await touchedSince(trash, entry.lastAccessMs)) {
      try {
        await rename(trash, entry.path);
      } catch {
        // That reader's miss already cloned it into the slot again; ours is surplus.
        await removeQuietly(trash);
      }
      return null;
    }
    return trash;
  }

  /**
   * Deletes what killed processes leave behind: .tmp and .trash entries and
   * locks older than cloneTimeoutMs. A live clone's .tmp directory is never
   * that old (git is killed at the clone timeout), and a lock that old counts
   * as stale anyway (cloneOnce takes it over). A .trash entry is dated when it
   * enters .trash (moveToTrash), so a delete that failed is retried once the
   * entry is that old, and no sweep, here or in another process, reaps a
   * checkout that the sweep which moved it may still put back.
   */
  async function reapDebris(at: number): Promise<void> {
    for (const dir of [CACHE_LAYOUT.tmpDir, CACHE_LAYOUT.trashDir, CACHE_LAYOUT.locksDir]) {
      let names: string[];
      try {
        names = await readdir(join(root, dir));
      } catch (error) {
        if (errnoCode(error) === "ENOENT") continue;
        throw error;
      }
      for (const name of names) {
        const path = join(root, dir, name);
        let mtimeMs: number;
        try {
          ({ mtimeMs } = await stat(path));
        } catch (error) {
          if (errnoCode(error) === "ENOENT") continue;
          throw error;
        }
        if (at - mtimeMs > cloneTimeoutMs) await removeQuietly(path);
      }
    }
  }

  /**
   * One eviction pass. It lists the complete checkouts, reads the clock once
   * and plans (planEviction). It then moves every planned checkout into .trash
   * before deleting any of them: the moves are quick, so little time passes
   * between deciding and moving, while a large checkout can take a while to
   * delete. Last, it reaps debris.
   */
  async function runSweep(): Promise<SweepResult> {
    const entries = await listCacheEntries(root);
    const at = now();
    const plan = planEviction(entries, { maxBytes, minIdleMs, maxIdleMs, now: at });
    const evicted: SweepResult["evicted"] = [];
    const moved: string[] = [];
    let totalBytes = entries.reduce((sum, entry) => sum + entry.sizeBytes, 0);
    for (const { entry, reason } of plan) {
      const trash = await moveOutUnlessTouched(entry);
      if (trash === null) continue;
      moved.push(trash);
      evicted.push({ repoId: entry.repoId, commitSha: entry.commitSha, reason });
      totalBytes -= entry.sizeBytes;
    }
    for (const trash of moved) await removeQuietly(trash);
    await reapDebris(at);
    return { evicted, totalBytes };
  }

  /**
   * One sweep at a time per process. A request that arrives while one runs is
   * answered by one more sweep after it, not by the running one, which listed
   * the cache before the request's checkout landed. Every request made in the
   * meantime shares that one follow-up.
   */
  function sweep(): Promise<SweepResult> {
    if (sweepRunning === null) {
      sweepRunning = runSweep().finally(() => {
        sweepRunning = null;
      });
      return sweepRunning;
    }
    sweepQueued ??= sweepRunning
      .catch(() => undefined)
      .then(() => {
        sweepQueued = null;
        return sweep();
      });
    return sweepQueued;
  }

  /** Keeps the cap after the cache grew. A failed sweep never fails the checkout it followed. */
  async function sweepAfterInsert(): Promise<void> {
    try {
      await sweep();
    } catch (error) {
      console.warn("repo cache: the sweep after a new checkout failed", error);
    }
  }

  async function tryLock(lockPath: string): Promise<boolean> {
    let handle;
    try {
      handle = await open(lockPath, "wx");
    } catch (error) {
      if (errnoCode(error) === "EEXIST") return false;
      throw error;
    }
    try {
      await handle.writeFile(`${process.pid}\n`);
    } finally {
      await handle.close();
    }
    return true;
  }

  /** "gone" when its holder released it, "stale" when older than any clone may take, else "held". */
  async function lockState(lockPath: string): Promise<"gone" | "stale" | "held"> {
    try {
      const { mtimeMs } = await stat(lockPath);
      return now() - mtimeMs > cloneTimeoutMs ? "stale" : "held";
    } catch (error) {
      if (errnoCode(error) === "ENOENT") return "gone";
      throw error;
    }
  }

  /**
   * Deletes a lock, and says whether it is gone. One we fail to delete stays,
   * goes stale after cloneTimeoutMs, and is taken over then.
   */
  async function unlock(lockPath: string): Promise<boolean> {
    try {
      await unlink(lockPath);
      return true;
    } catch (error) {
      return errnoCode(error) === "ENOENT";
    }
  }

  /** Clones into .tmp and moves it into place: true if this clone landed, false if another did. */
  async function cloneInto(request: CheckoutRequest, target: string): Promise<boolean> {
    // Outside the try: an error from getToken (a revoked grant, say) must reach
    // the caller unchanged so the activity can classify it.
    const token = await request.getToken();
    const tmp = join(root, CACHE_LAYOUT.tmpDir, randomUUID());
    await mkdir(tmp, { recursive: true });
    const deadline = Date.now() + cloneTimeoutMs;
    const git = (args: string[], withToken = false) =>
      runGit(args, {
        cwd: tmp,
        token: withToken ? token : null,
        signal: request.signal,
        timeoutMs: Math.max(1, deadline - Date.now()),
      });

    try {
      await git(["init", "--quiet"]);
      // runGit already passes core.symlinks=false on every call; recording it
      // in the checkout's own config keeps symlinks inert for any later git
      // command run inside the checkout, by anyone.
      await git(["config", "core.symlinks", "false"]);
      await git(
        [
          "fetch",
          "--depth",
          "1",
          "--no-tags",
          "--no-recurse-submodules",
          request.cloneUrl,
          request.commitSha,
        ],
        true,
      );
      await git(["checkout", "--quiet", "--detach", "--no-recurse-submodules", "FETCH_HEAD"]);
      const checkedOut = normalizeCommitSha((await git(["rev-parse", "HEAD"])).stdout);
      if (checkedOut !== request.commitSha) {
        throw new Error(
          `fetched ${request.commitSha} of ${request.repoId} but HEAD is ${checkedOut}: ` +
            "the id does not name a commit",
        );
      }

      const meta: CheckoutMeta = {
        ...(await measureWorkTree(tmp)),
        clonedAt: new Date(now()).toISOString(),
      };
      await writeFile(join(tmp, ".git", CACHE_LAYOUT.metaFile), JSON.stringify(meta));
      const access = join(tmp, ".git", CACHE_LAYOUT.accessFile);
      await writeFile(access, "");
      const at = new Date(now());
      await utimes(access, at, at);

      await mkdir(dirname(target), { recursive: true });
      try {
        await rename(tmp, target);
      } catch (error) {
        // Another writer got there first (Linux says ENOTEMPTY or EEXIST,
        // Windows EPERM): its checkout is as good as ours.
        if (await touchIfComplete(target)) {
          await removeQuietly(tmp);
          return false;
        }
        throw new Error(
          `could not move the checkout of ${request.repoId} at ${request.commitSha} into the cache`,
          { cause: error },
        );
      }
      return true;
    } catch (error) {
      await removeQuietly(tmp);
      throw error;
    }
  }

  async function cloneOnce(request: CheckoutRequest, target: string): Promise<string> {
    request.signal?.throwIfAborted();
    const lockPath = join(
      root,
      CACHE_LAYOUT.locksDir,
      `${request.repoId}__${request.commitSha}.lock`,
    );
    await mkdir(dirname(lockPath), { recursive: true });
    // Twice the clone timeout: the holder may have taken the lock just before
    // us and need all of its clone time, then the measuring and the rename; a
    // dead holder's lock only turns stale cloneTimeoutMs after it was taken.
    const giveUpAt = Date.now() + 2 * cloneTimeoutMs;

    while (!(await tryLock(lockPath))) {
      // Another process is cloning this commit: wait for its checkout.
      if (await touchIfComplete(target)) return target;
      const state = await lockState(lockPath);
      // Released: try to take it straight away.
      if (state === "gone") continue;
      // Left behind by a holder that died: take it over. A stale lock that
      // cannot be deleted is retried at the polling pace, until the deadline.
      if (state === "stale" && (await unlock(lockPath))) continue;
      if (Date.now() > giveUpAt) {
        throw new Error(
          `timed out waiting for another process to check out ${request.repoId} at ${request.commitSha}`,
        );
      }
      await sleep(LOCK_POLL_MS, undefined, { signal: request.signal });
    }

    let landed: boolean;
    try {
      // The previous holder may have finished between our first look and the lock.
      if (await touchIfComplete(target)) return target;
      // Anything else at the target is debris — a partial clone, or a checkout
      // whose meta is unreadable.
      await discard(target);
      landed = await cloneInto(request, target);
    } finally {
      await unlock(lockPath);
    }
    // Only a checkout this process put in place grew the cache; one another
    // writer landed first is that writer's sweep to account for.
    if (landed) await sweepAfterInsert();
    return target;
  }

  /** For each clone in `inFlight`, under the same key: what stops it, and how many callers wait for it. */
  const waiting = new Map<string, { stop: AbortController; callers: number }>();

  /**
   * Waits for this process's one clone of a commit, and starts it when none is
   * running (or the running one is being stopped).
   *
   * The clone runs on a signal of its own, not on the first caller's: every
   * page activity on a cold host waits for the same clone, and cancelling one
   * of them must not fail the others with an AbortError they never asked for.
   * A caller whose signal aborts stops waiting at once; the clone is stopped
   * when no caller is left waiting for it. The first caller's getToken serves
   * them all.
   */
  async function joinClone(key: string, request: CheckoutRequest, target: string): Promise<string> {
    request.signal?.throwIfAborted();
    let pending = inFlight.get(key);
    let share = waiting.get(key);
    if (pending === undefined || share === undefined || share.stop.signal.aborted) {
      const fresh = { stop: new AbortController(), callers: 0 };
      const started: Promise<string> = cloneOnce(
        { ...request, signal: fresh.stop.signal },
        target,
      ).finally(() => {
        // A stopped clone may have been replaced already; leave its successor be.
        if (inFlight.get(key) === started) {
          inFlight.delete(key);
          waiting.delete(key);
        }
      });
      inFlight.set(key, started);
      waiting.set(key, fresh);
      pending = started;
      share = fresh;
    }
    share.callers += 1;
    try {
      return await abortable(pending, request.signal);
    } finally {
      share.callers -= 1;
      // Nobody waits any more: stop the clone if it still runs (after it
      // settled, this changes nothing).
      if (share.callers === 0) share.stop.abort();
    }
  }

  return {
    pathFor,

    async ensureCheckout(request) {
      const target = pathFor(request.repoId, request.commitSha);
      if (await touchIfComplete(target)) return target;
      return await joinClone(`${request.repoId}/${request.commitSha}`, request, target);
    },

    async readMeta(repoId, commitSha) {
      return await readCheckoutMeta(pathFor(repoId, commitSha));
    },

    async evict(repoId, commitSha) {
      await discard(pathFor(repoId, commitSha));
    },

    async purgeRepo(repoId) {
      assertSafeRepoId(repoId);
      const repoDir = join(root, repoId);
      let names: string[];
      try {
        names = await readdir(repoDir);
      } catch (error) {
        const code = errnoCode(error);
        if (code === "ENOENT" || code === "ENOTDIR") return;
        throw error;
      }
      for (const name of names) await discard(join(repoDir, name));
    },

    sweep,

    startIdleSweeper() {
      const sweepInBackground = () => {
        sweep().catch((error: unknown) => {
          console.warn("repo cache: the idle sweep failed", error);
        });
      };
      // One sweep straight away: what a crashed or restarted process left (its
      // debris, checkouts that expired while it was down) should not wait a
      // whole interval, nor forever under restarts more frequent than that.
      sweepInBackground();
      const timer = setInterval(sweepInBackground, sweepIntervalMs);
      // A timer that only tidies the cache must never keep the process alive.
      timer.unref();
      return () => clearInterval(timer);
    },
  };
}
