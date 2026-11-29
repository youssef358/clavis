import { readdir, readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import { isNormalizedCommitSha } from "../wiki/identity.js";
import type { CheckoutMeta } from "./repo-cache.js";

/**
 * Names inside the cache root. Dot-directories are never cache entries, which
 * is why a repo id may not start with a dot. The two marker files live inside
 * the checkout's own .git, so they vanish with it and no agent tool lists them.
 *
 * Defined here, next to the listing that reads it; repo-cache.ts re-exports it.
 */
export const CACHE_LAYOUT = {
  tmpDir: ".tmp",
  trashDir: ".trash",
  locksDir: ".locks",
  /** In `<checkout>/.git/`: the CheckoutMeta JSON. Its presence means "complete". */
  metaFile: "clavis-meta.json",
  /** In `<checkout>/.git/`: its mtime is the checkout's last access. */
  accessFile: "clavis-access",
} as const;

/** One complete checkout, as the eviction planner sees it. */
export interface CacheEntry {
  repoId: string;
  commitSha: string;
  /** Absolute path of the checkout. */
  path: string;
  /** The work tree's size, measured once when it was cloned (CheckoutMeta.sizeBytes). */
  sizeBytes: number;
  /** The access marker's mtime: when ensureCheckout last handed this checkout out. */
  lastAccessMs: number;
}

export interface SweepResult {
  /** The checkouts this sweep removed, in the order it removed them. */
  evicted: Array<{ repoId: string; commitSha: string; reason: "size" | "idle" }>;
  /** Bytes of the listed checkouts still in the cache afterwards, by their meta. */
  totalBytes: number;
}

const checkoutMetaSchema = z.object({
  sizeBytes: z.number().int().nonnegative(),
  fileCount: z.number().int().nonnegative(),
  clonedAt: z.string(),
});

function errnoCode(error: unknown): string | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
}

/** A checkout's meta, or null when it has none (or none that parses): such a checkout is not complete. */
export async function readCheckoutMeta(checkout: string): Promise<CheckoutMeta | null> {
  let text: string;
  try {
    text = await readFile(join(checkout, ".git", CACHE_LAYOUT.metaFile), "utf8");
  } catch (error) {
    const code = errnoCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = checkoutMetaSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** The access marker's mtime, or null when the checkout (or its marker) is not there. */
export async function readLastAccess(checkout: string): Promise<number | null> {
  try {
    return (await stat(join(checkout, ".git", CACHE_LAYOUT.accessFile))).mtimeMs;
  } catch (error) {
    const code = errnoCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
}

/** Names of the subdirectories of `dir`, sorted; none when `dir` does not exist. */
async function subdirectories(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    const code = errnoCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw error;
  }
}

/** The entry for `<root>/<repoId>/<commitSha>/`, or null when it is not a complete checkout. */
async function readEntry(
  root: string,
  repoId: string,
  commitSha: string,
): Promise<CacheEntry | null> {
  const path = join(root, repoId, commitSha);
  const meta = await readCheckoutMeta(path);
  if (meta === null) return null;
  const lastAccessMs = await readLastAccess(path);
  if (lastAccessMs === null) return null;
  return { repoId, commitSha, path, sizeBytes: meta.sizeBytes, lastAccessMs };
}

/**
 * Every complete checkout under `rootDir`: the `<rootDir>/<repoId>/<commitSha>/`
 * directories that hold both a meta file and an access marker. The cache's own
 * dot-directories (.tmp, .trash, .locks) are skipped, and so is anything that
 * is not a complete checkout: a directory with no meta is debris that
 * ensureCheckout replaces on its next miss, with no size to account for.
 * Symbolic links are never followed (a Dirent reports a link, not a directory).
 *
 * A directory that cannot be read (EACCES, EIO, a meta file that is a
 * directory) is left out with a warning, not thrown: one bad entry must not
 * stop every sweep, which would end the size cap and idle expiry for the
 * whole cache. Only an unreadable cache root fails the listing.
 */
export async function listCacheEntries(rootDir: string): Promise<CacheEntry[]> {
  const root = resolve(rootDir);
  const entries: CacheEntry[] = [];
  const unreadable: Array<{ path: string; error: unknown }> = [];
  for (const repoId of await subdirectories(root)) {
    if (repoId.startsWith(".")) continue;
    let commitShas: string[];
    try {
      commitShas = await subdirectories(join(root, repoId));
    } catch (error) {
      unreadable.push({ path: join(root, repoId), error });
      continue;
    }
    for (const commitSha of commitShas) {
      if (!isNormalizedCommitSha(commitSha)) continue;
      try {
        const entry = await readEntry(root, repoId, commitSha);
        if (entry !== null) entries.push(entry);
      } catch (error) {
        unreadable.push({ path: join(root, repoId, commitSha), error });
      }
    }
  }
  if (unreadable.length > 0) {
    console.warn("repo cache: the listing skipped what it could not read", unreadable);
  }
  return entries;
}

/**
 * Decides what a sweep evicts. Pure, so the policy is tested without a disk.
 *
 *  - A checkout used within `minIdleMs` is never chosen, whatever the cap says:
 *    a reader (a page activity, a Q&A request) may still be reading it, and a
 *    checkout that was just cloned is always this fresh.
 *  - A checkout idle for longer than `maxIdleMs` is always chosen ("idle"), even
 *    under the cap, so source code does not linger on disk for a repository
 *    nobody reads any more.
 *  - Then, while the rest is over `maxBytes`, the least recently used go first
 *    ("size"). When everything left is protected the cache stays over the cap
 *    until a later sweep: that is the price of never pulling a checkout out
 *    from under a reader.
 *
 * Ties in last access break by path, so a plan is deterministic.
 */
export function planEviction(
  entries: CacheEntry[],
  opts: { maxBytes: number; minIdleMs: number; maxIdleMs: number; now: number },
): Array<{ entry: CacheEntry; reason: "size" | "idle" }> {
  const leastRecentFirst = [...entries].sort(
    (a, b) => a.lastAccessMs - b.lastAccessMs || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
  );
  const plan: Array<{ entry: CacheEntry; reason: "size" | "idle" }> = [];
  const evictable: CacheEntry[] = [];
  let totalBytes = 0;
  for (const entry of leastRecentFirst) {
    const idleMs = opts.now - entry.lastAccessMs;
    if (idleMs >= opts.minIdleMs && idleMs > opts.maxIdleMs) {
      plan.push({ entry, reason: "idle" });
      continue;
    }
    totalBytes += entry.sizeBytes;
    if (idleMs >= opts.minIdleMs) evictable.push(entry);
  }
  for (const entry of evictable) {
    if (totalBytes <= opts.maxBytes) break;
    plan.push({ entry, reason: "size" });
    totalBytes -= entry.sizeBytes;
  }
  return plan;
}
