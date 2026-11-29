/**
 * Every member a Generation's outcome is told to: who triggered it, then each other member who
 * asked for it while an earlier run was going (GenerateWikiInput.requestedBy), once each.
 */
export function membersToNotify(run: {
  userId: string;
  requestedBy?: readonly string[];
}): string[] {
  return [...new Set([run.userId, ...(run.requestedBy ?? [])])];
}
