const FULL_SHA1 = /^[0-9a-f]{40}$/;

/**
 * The one seam where a commit SHA enters the product.
 *
 * git and GitHub hand SHAs back with trailing newlines and in either case, but
 * everything downstream compares them as plain strings: the revision cache's
 * partial unique indexes on wiki_revisions, and the repo cache's directory
 * names. One stray uppercase letter would be a silent cache miss there, or a
 * second checkout of the same commit here.
 *
 * Only a full 40-character id is accepted. An abbreviated SHA is ambiguous by
 * nature, and accepting any other length would let two spellings of one commit
 * coexist.
 */
export function normalizeCommitSha(input: string): string {
  const sha = input.trim().toLowerCase();
  if (!isNormalizedCommitSha(sha)) {
    throw new Error(`not a full 40-character commit SHA: ${JSON.stringify(input.slice(0, 80))}`);
  }
  return sha;
}

/** Whether `value` is already what normalizeCommitSha returns: 40 lowercase hex characters. */
export function isNormalizedCommitSha(value: string): boolean {
  return FULL_SHA1.test(value);
}
