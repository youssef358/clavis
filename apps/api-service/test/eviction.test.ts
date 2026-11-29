import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  CACHE_LAYOUT,
  listCacheEntries,
  planEviction,
  type CacheEntry,
} from "../src/clone/eviction.js";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const T = Date.parse("2026-10-10T12:00:00.000Z");
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

const roots: string[] = [];

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function newRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "clavis-eviction-"));
  roots.push(root);
  return root;
}

/**
 * The two files the listing reads in a checkout ensureCheckout completed: the
 * meta in .git, and the access marker whose mtime is the last use.
 */
function completeCheckout(
  root: string,
  repoId: string,
  commitSha: string,
  sizeBytes: number,
  usedAt: number,
): string {
  const path = join(root, repoId, commitSha);
  mkdirSync(join(path, ".git"), { recursive: true });
  writeFileSync(
    join(path, ".git", CACHE_LAYOUT.metaFile),
    JSON.stringify({ sizeBytes, fileCount: 1, clonedAt: new Date(usedAt).toISOString() }),
  );
  const marker = join(path, ".git", CACHE_LAYOUT.accessFile);
  writeFileSync(marker, "");
  utimesSync(marker, new Date(usedAt), new Date(usedAt));
  return path;
}

describe("planEviction", () => {
  const LIMITS = { maxBytes: 100, minIdleMs: HOUR, maxIdleMs: 7 * DAY, now: T };

  function entry(repoId: string, sizeBytes: number, idleMs: number): CacheEntry {
    return {
      repoId,
      commitSha: SHA_A,
      path: `/cache/${repoId}/${SHA_A}`,
      sizeBytes,
      lastAccessMs: T - idleMs,
    };
  }

  function summary(plan: ReturnType<typeof planEviction>): Array<[string, string]> {
    return plan.map(({ entry, reason }) => [entry.repoId, reason]);
  }

  it("evicts the least recently used first, and only until the cache fits", () => {
    const plan = planEviction(
      [
        entry("b", 40, 3 * HOUR),
        entry("a", 40, 5 * HOUR),
        entry("c", 40, 2 * HOUR),
        entry("d", 40, 4 * HOUR),
      ],
      LIMITS,
    );
    // 160 bytes against a cap of 100: the two oldest go, which leaves 80.
    expect(summary(plan)).toEqual([
      ["a", "size"],
      ["d", "size"],
    ]);
  });

  it("never evicts a checkout used within minIdle, even when the cache stays over the cap", () => {
    const plan = planEviction([entry("busy", 500, HOUR - 1), entry("old", 50, 2 * HOUR)], LIMITS);
    expect(summary(plan)).toEqual([["old", "size"]]);
  });

  it("expires a checkout idle longer than maxIdle under the cap, and stops counting it", () => {
    const plan = planEviction([entry("stale", 90, 8 * DAY), entry("recent", 60, 2 * HOUR)], LIMITS);
    // Without the expired 90 bytes the cache fits, so nothing goes for size.
    expect(summary(plan)).toEqual([["stale", "idle"]]);
  });

  it("evicts nothing from a cache that fits, with nothing expired", () => {
    expect(planEviction([entry("a", 40, 3 * HOUR), entry("b", 60, 5 * DAY)], LIMITS)).toEqual([]);
  });

  it("protects a checkout in use even when it is past maxIdle", () => {
    const plan = planEviction([entry("a", 1, 30 * MINUTE)], { ...LIMITS, maxIdleMs: 10 * MINUTE });
    expect(plan).toEqual([]);
  });
});

describe("listCacheEntries", () => {
  it("lists each complete checkout with its size and last access, and nothing else", async () => {
    const root = newRoot();
    const a = completeCheckout(root, "repo-a", SHA_A, 1200, T - HOUR);
    const b = completeCheckout(root, "repo-b", SHA_B, 3400, T - 2 * HOUR);
    // None of these is a checkout to account for: one inside the cache's own
    // directories, one not named by a commit, a directory with no meta (debris
    // that ensureCheckout replaces), one whose meta does not parse, one with no
    // access marker, and a stray file.
    completeCheckout(root, CACHE_LAYOUT.trashDir, SHA_A, 5, T);
    completeCheckout(root, "repo-c", "not-a-commit", 5, T);
    mkdirSync(join(root, "repo-d", SHA_A, ".git"), { recursive: true });
    const corrupt = completeCheckout(root, "repo-e", SHA_A, 5, T);
    writeFileSync(join(corrupt, ".git", CACHE_LAYOUT.metaFile), "{ not json");
    const unmarked = completeCheckout(root, "repo-f", SHA_A, 5, T);
    rmSync(join(unmarked, ".git", CACHE_LAYOUT.accessFile));
    writeFileSync(join(root, "notes.txt"), "a stray file");

    await expect(listCacheEntries(root)).resolves.toEqual([
      { repoId: "repo-a", commitSha: SHA_A, path: a, sizeBytes: 1200, lastAccessMs: T - HOUR },
      { repoId: "repo-b", commitSha: SHA_B, path: b, sizeBytes: 3400, lastAccessMs: T - 2 * HOUR },
    ]);
  });

  it("leaves out a checkout it cannot read, says so, and lists the rest", async () => {
    const root = newRoot();
    const readable = completeCheckout(root, "repo-a", SHA_A, 1200, T - HOUR);
    // A meta "file" that is a directory: reading it fails with EISDIR, which
    // says neither "not there" nor "not valid".
    const broken = completeCheckout(root, "repo-b", SHA_B, 5, T);
    rmSync(join(broken, ".git", CACHE_LAYOUT.metaFile));
    mkdirSync(join(broken, ".git", CACHE_LAYOUT.metaFile));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await expect(listCacheEntries(root)).resolves.toEqual([
        {
          repoId: "repo-a",
          commitSha: SHA_A,
          path: readable,
          sizeBytes: 1200,
          lastAccessMs: T - HOUR,
        },
      ]);
      expect(warn).toHaveBeenCalledOnce();
      expect(warn.mock.calls[0]).toMatchObject([
        "repo cache: the listing skipped what it could not read",
        [{ path: broken, error: { code: "EISDIR" } }],
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  it("lists nothing for a cache root that does not exist yet", async () => {
    await expect(listCacheEntries(join(newRoot(), "not-yet"))).resolves.toEqual([]);
  });
});
