import { z } from "zod";
import {
  GENERATION_NOTIFICATION_TYPES,
  generationNotificationPayload,
  schedulePausedPayload,
  type GenerationNotificationPayload,
  type GenerationNotificationType,
  type SchedulePausedPayload,
} from "@clavis/shared";
import { withOrgContext, type Db, type DbTx } from "../db/client.js";
import { notifications } from "../db/schema.js";

const generationType = z.enum(GENERATION_NOTIFICATION_TYPES);

export type NewNotification = {
  orgId: string;
  /** Who the notification is for: a member of the Organization. */
  userId: string;
} & (
  | { type: GenerationNotificationType; payload: GenerationNotificationPayload }
  | { type: "refresh.schedule_paused"; payload: SchedulePausedPayload }
);

/**
 * Inserts an in-app notification for one member of an Organization.
 *
 * Everything is validated before the database is touched: `notifications.type`
 * is free text and `payload` untyped jsonb, so a malformed row would only
 * surface later, as a notification the web app cannot render, long after the
 * activity that wrote it is gone. The type must also agree with the outcome —
 * a `generation.succeeded` that reports a failure is a writer bug, not news.
 * A failure carries only `{ kind, reason, message }`: the worker's diagnostics
 * (`FailureInfo.detail`) stay on the revision row, and the strict schema
 * rejects them here.
 *
 * `notifications` is a strict org-scoped table, so the insert runs in the
 * Organization's own context; no other org, and not the platform, can read it.
 *
 * Delivery is at least once: nothing here deduplicates, so a finalize activity
 * that Temporal retries after this insert committed writes a second row.
 */
export async function notify(db: Db, n: NewNotification): Promise<void> {
  await withOrgContext(db, n.orgId, (tx) => notifyIn(tx, n));
}

/**
 * The same, inside a transaction already in the Organization's context, so
 * the notification commits, or rolls back, with what it reports.
 */
export async function notifyIn(tx: DbTx, n: NewNotification): Promise<void> {
  const { type, payload } = parsed(n);
  await tx.insert(notifications).values({ orgId: n.orgId, userId: n.userId, type, payload });
}

/** The notification's type and payload, checked against the shared contract. */
function parsed(n: NewNotification): {
  type: NewNotification["type"];
  payload: GenerationNotificationPayload | SchedulePausedPayload;
} {
  if (n.type === "refresh.schedule_paused") {
    return { type: n.type, payload: schedulePausedPayload.parse(n.payload) };
  }
  const type = generationType.parse(n.type);
  const payload = generationNotificationPayload.parse(n.payload);
  if ((type === "generation.failed") !== (payload.outcome === "failed")) {
    throw new Error(`a ${type} notification cannot report the outcome "${payload.outcome}"`);
  }
  return { type, payload };
}
