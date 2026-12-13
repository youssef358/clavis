// Types only. The generateWiki workflow imports this module with `import type`,
// and workflow code may import nothing with side effects, so every import here
// is type-only and this file must never gain a value export.
import type { ModelRef } from "../llm/models.js";
import type { OutlinePageKind } from "../wiki/types.js";

/** What started a Generation: adding the repository, a member's Refresh, or a private schedule. */
export type RunTrigger = "add" | "refresh" | "scheduled";

/** A Generation a member asked for, as the API (or the queue, queuedGeneration) starts it. */
export interface MemberGenerationInput {
  orgId: string;
  repoId: string;
  trigger: "add" | "refresh";
  /** The member who triggered it; notifications go to them. */
  userId: string;
  /**
   * The other members who asked for this Generation while an earlier run was going, set only by
   * the queue: each is told how it ended, as `userId` is.
   */
  requestedBy?: string[];
}

/**
 * The scheduled refresh of a public wiki, a run of the Platform itself: no Organization, no
 * member, paid from the scheduler's own daily cap, and recorded in platform_refresh_runs.
 */
export interface PlatformGenerationInput {
  platform: true;
  repoId: string;
}

/**
 * A run of an Organization's private schedule: no member asked for it, so every member is told
 * how it ends, and it counts toward the Organization's quota and private budget as a Refresh does.
 */
export interface ScheduledGenerationInput {
  orgId: string;
  repoId: string;
  trigger: "scheduled";
}

/** The generateWiki workflow's argument. */
export type GenerateWikiInput =
  MemberGenerationInput | ScheduledGenerationInput | PlatformGenerationInput;

/** A member's ask for a Generation that found one running: the queue's signal. */
export interface GenerationRequest {
  userId: string;
  trigger: "add" | "refresh";
}

/** The queuedGeneration workflow's argument, as the API starts it. */
export interface GenerationQueue {
  orgId: string;
  repoId: string;
  /** generateWiki's workflow id for (orgId, repoId): the id the queue waits for, then starts. */
  generationWorkflowId: string;
  /** The fresh run's execution timeout: the API's own, for every run it starts. */
  executionTimeoutMs: number;
}

/**
 * Everything the activities after preflight need, resolved once by preflight.
 * It travels through workflow history, so it holds no secret: `model` names a
 * key source, not a key, and `installationId` is only an id — tokens are
 * minted inside the activity that clones.
 */
export interface GenerationJob {
  /** The Organization that asked; null for a Platform run. */
  orgId: string | null;
  repoId: string;
  repoFullName: string;
  /** The member who asked; null for a Platform run. */
  userId: string | null;
  /** GenerateWikiInput.requestedBy; absent from a job a worker of older code handed over. */
  requestedBy?: string[];
  trigger: RunTrigger;
  revisionId: string;
  /** The revision's org: null for a public revision, the Organization for a private one. */
  revisionOrgId: string | null;
  /**
   * The Temporal execution, `<workflowId>/<runId>`: the lease holder every
   * claim-checked write must name.
   */
  claimant: string;
  /**
   * The row this attempt is counted under (not Temporal's run id): in generation_runs, or in
   * platform_refresh_runs for a Platform run.
   */
  runId: string;
  /** Normalised: 40 lowercase hex characters. */
  commitSha: string;
  cloneUrl: string;
  /** The installation that covered a private repository at preflight; null for public. */
  installationId: string | null;
  model: ModelRef;
  generatorVersion: string;
  pageConcurrency: number;
}

export type PreflightResult =
  | { kind: "cache_hit"; revisionId: string }
  | { kind: "busy" }
  | { kind: "generate"; job: GenerationJob };

/**
 * What planOutline returns to the workflow: just enough to fan out. The full
 * outline is saved on the revision row instead, because Temporal payloads are
 * capped at 2 MB and history keeps every one.
 */
export interface OutlineSummary {
  pages: Array<{ slug: string; kind: OutlinePageKind }>;
}

/**
 * A failed Generation, as recorded on the revision and the notification.
 * `detail` holds diagnostics for the revision row only (the cause chain's
 * messages, at most 2,000 characters, never a request body); notifications
 * carry only kind, reason and message.
 */
export interface FailureInfo {
  kind: "user_fixable" | "system";
  reason: string;
  message: string;
  detail: string | null;
}

/**
 * The workflow's result. A failed Generation is a recorded outcome, not a
 * workflow error, so the workflow completes with `outcome: "failed"`.
 */
export interface GenerateWikiResult {
  /** "busy": a Platform run found another run generating the same revision, and did nothing. */
  outcome: "published" | "cache_hit" | "failed" | "busy";
  revisionId: string | null;
  failure: FailureInfo | null;
}
