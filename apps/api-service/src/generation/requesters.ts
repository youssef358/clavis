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
