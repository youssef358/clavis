import { z } from "zod";
import {
  NOTIFICATION_TYPES,
  generationNotificationPayload,
  type GenerationNotificationPayload,
  type NotificationType,
} from "@clavis/shared";
import { withOrgContext, type Db } from "../db/client.js";
import { notifications } from "../db/schema.js";

const notificationType = z.enum(NOTIFICATION_TYPES);

export interface NewNotification {
  orgId: string;
  /** Who the notification is for: the member who added or refreshed the repository. */
  userId: string;
  type: NotificationType;
  payload: GenerationNotificationPayload;
}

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
  const type = notificationType.parse(n.type);
  const payload = generationNotificationPayload.parse(n.payload);
  if ((type === "generation.failed") !== (payload.outcome === "failed")) {
    throw new Error(`a ${type} notification cannot report the outcome "${payload.outcome}"`);
  }

  await withOrgContext(db, n.orgId, async (tx) => {
    await tx.insert(notifications).values({ orgId: n.orgId, userId: n.userId, type, payload });
  });
}
