/** The one task queue: the API starts generations on it and the worker polls it. */
export const TASK_QUEUE = "clavis";

/**
 * The workflow id of an Organization's generation of one repository.
 *
 * One id per (Organization, Repository) is the duplicate guard: Temporal
 * refuses to start a second execution under an id that is still running, so a
 * double-clicked Refresh or a re-add during a run never starts a second
 * generation. Pure, so the API and the worker can both import it.
 */
export function generationWorkflowId(orgId: string, repoId: string): string {
  return `generate-wiki:${orgId}:${repoId}`;
}

/**
 * The workflow id of the queue that holds the requests for a Generation of one
 * repository that came while one was running (queuedGeneration): one per
 * (Organization, Repository), so every such request joins the same queue.
 */
export function queuedGenerationWorkflowId(orgId: string, repoId: string): string {
  return `generate-wiki-queue:${orgId}:${repoId}`;
}
