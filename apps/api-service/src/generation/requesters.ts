import type { Db } from "../db/client.js";
import { orgMemberIds } from "../auth/membership.js";
import type { RunTrigger } from "./job.js";

/**
 * Everyone told how an Organization's Generation ended: for a run a private schedule started,
 * every member of the Organization at that moment; otherwise the members who asked for it.
 */
export async function generationRecipients(
  db: Db,
  orgId: string,
  run: { trigger: RunTrigger; userId?: string | null; requestedBy?: readonly string[] },
): Promise<string[]> {
  return run.trigger === "scheduled" ? orgMemberIds(db, orgId) : membersToNotify(run);
}

/**
 * Every member a Generation's outcome is told to: who triggered it, then each other member who
 * asked for it while an earlier run was going (MemberGenerationInput.requestedBy), once each.
 * A run no member triggered tells nobody here.
 */
export function membersToNotify(run: {
  userId?: string | null;
  requestedBy?: readonly string[];
}): string[] {
  const asked = run.userId === undefined || run.userId === null ? [] : [run.userId];
  return [...new Set([...asked, ...(run.requestedBy ?? [])])];
}
