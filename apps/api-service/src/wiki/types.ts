/**
 * A source reference recorded on a wiki page for code an agent actually read:
 * a repo-relative POSIX path and a 1-based, inclusive line range.
 */
export interface Citation {
  path: string;
  startLine: number;
  endLine: number;
}

/**
 * `quarantined` is a public revision hidden because its repository turned
 * private. It is never served, and it is restored if the repository turns
 * public again — never deleted, and never moved to an org (org_id is immutable).
 */
export type RevisionStatus = "generating" | "published" | "failed" | "quarantined";

/**
 * What makes two Generations the same revision. `orgId` is null for a public
 * repository's shared revision and the Organization's id for a private one, so
 * the same commit can have both.
 */
export interface RevisionIdentity {
  repoId: string;
  orgId: string | null;
  commitSha: string;
  generatorVersion: string;
}

export type OutlinePageKind = "overview" | "architecture" | "topic";

export interface OutlinePage {
  slug: string;
  title: string;
  summary: string;
  kind: OutlinePageKind;
  candidateFiles: string[];
}

/** Array order is page position: overview first, architecture second. */
export interface Outline {
  pages: OutlinePage[];
}

export interface PageRecord {
  slug: string;
  title: string;
  markdown: string;
  citations: Citation[];
  position: number;
}

export type ArtifactKind = "llms_txt" | "llms_full_txt";

/**
 * A revision to read: its id and its org (null for a public revision), which
 * picks the context every read of it runs in.
 */
export type RevisionRef = { revisionId: string; orgId: string | null };

/**
 * A writer's proof of ownership. `orgId` is the REVISION's org (null for a
 * public revision), which is also the context every write runs in.
 */
export interface ClaimRef {
  revisionId: string;
  orgId: string | null;
  claimant: string;
}
