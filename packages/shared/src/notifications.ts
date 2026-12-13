import { z } from "zod";

/**
 * Every in-app notification type the product writes. `notifications.type` is
 * free text in the database, so this list is the one place the set is defined:
 * the worker writes these names and the web app renders by them.
 */
export const NOTIFICATION_TYPES = [
  "generation.succeeded",
  "generation.failed",
  "refresh.schedule_paused",
] as const;

export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

/** The types that tell how a Generation ended, whose payload is generationNotificationPayload. */
export const GENERATION_NOTIFICATION_TYPES = ["generation.succeeded", "generation.failed"] as const;

export type GenerationNotificationType = (typeof GENERATION_NOTIFICATION_TYPES)[number];

/**
 * Why a Generation failed, in words a member can act on. `reason` is a stable
 * code (`quota_exceeded`, `llm_invalid_key`, `validation_failed`, …) and
 * `message` the sentence shown to the user — never a provider response body,
 * which can quote private source code.
 *
 * Exactly those three fields. The worker's FailureInfo also carries `detail`,
 * diagnostics drawn from the error's cause chain, which belong on the revision
 * row only. A caller copies `{ kind, reason, message }`; passing the whole
 * FailureInfo is rejected here, because the object is strict.
 */
export const generationFailure = z.strictObject({
  kind: z.enum(["user_fixable", "system"]),
  reason: z.string().min(1),
  message: z.string().min(1),
});

/**
 * The payload of both generation notification types. Strict, because it is
 * stored as untyped jsonb and rendered later: an unknown key is a writer bug,
 * not data. The refinement keeps outcome, failure and revision consistent, so
 * the web app never meets a "failed" notification with no reason or a
 * "published" one that points at no revision.
 */
export const generationNotificationPayload = z
  .strictObject({
    repoId: z.string().min(1),
    repoFullName: z.string().min(1),
    revisionId: z.string().min(1).nullable(),
    outcome: z.enum(["published", "cache_hit", "failed"]),
    failure: generationFailure.nullable(),
    /** Set only for a run a private schedule started, which no member asked for. */
    trigger: z.literal("scheduled").optional(),
  })
  .superRefine((payload, ctx) => {
    if (payload.outcome === "failed") {
      if (payload.failure === null) {
        ctx.addIssue({
          code: "custom",
          path: ["failure"],
          message: "a failed generation must say why it failed",
        });
      }
      return;
    }
    if (payload.failure !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["failure"],
        message: `a ${payload.outcome} generation carries no failure`,
      });
    }
    if (payload.revisionId === null) {
      ctx.addIssue({
        code: "custom",
        path: ["revisionId"],
        message: `a ${payload.outcome} generation must name its revision`,
      });
    }
  });

export type GenerationNotificationPayload = z.infer<typeof generationNotificationPayload>;

/**
 * The payload of `refresh.schedule_paused`: a private repository's automatic refresh stopped
 * because the dispatcher can no longer refresh it, and an admin must act before it resumes.
 * `reason` is a stable code (`source_unavailable`, `repo_too_large`, `repo_replaced`). Strict, as
 * the generation payload is.
 */
export const schedulePausedPayload = z.strictObject({
  repoId: z.string().min(1),
  repoFullName: z.string().min(1),
  reason: z.string().min(1),
});

export type SchedulePausedPayload = z.infer<typeof schedulePausedPayload>;
