import { eq } from "drizzle-orm";
import { withOrgContext, type Db } from "../db/client.js";
import { githubInstallations } from "../db/schema.js";

export interface InstallationRecord {
  orgId: string;
  installationId: string;
  accountLogin: string;
}

export type RecordInstallationResult =
  { ok: true; record: InstallationRecord } | { ok: false; reason: "installation_claimed" };

/**
 * Records an installation for an organization, idempotently — GitHub redirects
 * to the setup URL again on every "configure", and users re-run the flow.
 *
 * One installation belongs to exactly one organization (the unique index is
 * on installation_id alone), so there are three outcomes, told apart without
 * relying on a database error:
 *  - the insert lands: a new installation for this org;
 *  - it conflicts and the update reaches the row: this org's own installation,
 *    re-recorded (the account login is refreshed);
 *  - it conflicts and the update reaches nothing: RLS hides the row because
 *    another org owns it, and nothing is written.
 */
export async function recordInstallation(
  db: Db,
  record: InstallationRecord,
): Promise<RecordInstallationResult> {
  return withOrgContext(db, record.orgId, async (tx) => {
    const inserted = await tx
      .insert(githubInstallations)
      .values(record)
      .onConflictDoNothing({ target: githubInstallations.installationId })
      .returning({ id: githubInstallations.id });
    if (inserted.length > 0) return { ok: true, record };

    const refreshed = await tx
      .update(githubInstallations)
      .set({ accountLogin: record.accountLogin })
      .where(eq(githubInstallations.installationId, record.installationId))
      .returning({ id: githubInstallations.id });
    return refreshed.length > 0
      ? { ok: true, record }
      : { ok: false, reason: "installation_claimed" };
  });
}

/** Installations belonging to an organization. */
export async function listInstallations(db: Db, orgId: string): Promise<InstallationRecord[]> {
  return withOrgContext(db, orgId, (tx) =>
    tx
      .select({
        orgId: githubInstallations.orgId,
        installationId: githubInstallations.installationId,
        accountLogin: githubInstallations.accountLogin,
      })
      .from(githubInstallations)
      .where(eq(githubInstallations.orgId, orgId)),
  );
}
