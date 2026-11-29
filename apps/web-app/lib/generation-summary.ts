import type { GenerationStatus } from "@clavis/shared";

/** How a Generation status reads at a glance: going, fine, failed, or never generated. */
export type GenerationTone = "running" | "ok" | "failed" | "none";

/** What a running Generation adds: the member need not watch the page. */
export const RUNNING_NOTE = "Clavis notifies you when the wiki is published.";

/** A Generation status in words, as the Workspace shows it. */
export interface GenerationSummary {
  tone: GenerationTone;
  title: string;
  /** The phase in words, or the failure's message: always a sentence the API or this file wrote. */
  detail: string | null;
  /** Pages written so far, while the run writes them. */
  progress: { done: number; total: number } | null;
  /** A sentence after the detail: RUNNING_NOTE while a run goes. */
  note: string | null;
  /** When it started (running) or ended, with its label. */
  when: { label: string; at: string } | null;
}

type Running = NonNullable<GenerationStatus["running"]>;
type Outcome = "published" | "cache_hit" | "failed";

function running(run: Running): GenerationSummary {
  const title = run.trigger === "refresh" ? "Refreshing the wiki" : "Generating the wiki";
  const when = { label: "Started", at: run.startedAt };
  if (run.phase === "pages" && run.pagesDone !== null && run.pagesTotal !== null) {
    return {
      tone: "running",
      title,
      detail: `Writing pages: ${run.pagesDone} of ${run.pagesTotal} done.`,
      progress: { done: run.pagesDone, total: run.pagesTotal },
      note: RUNNING_NOTE,
      when,
    };
  }
  const detail =
    run.phase === "finishing"
      ? "Checking the pages and publishing the wiki."
      : "Reading the repository and planning the pages.";
  return { tone: "running", title, detail, progress: null, note: RUNNING_NOTE, when };
}

function finished(outcome: Outcome, failure: string | null, at: string): GenerationSummary {
  if (outcome === "failed") {
    return {
      tone: "failed",
      title: "The last generation failed",
      // A run that failed before failures were recorded (migration 0012) carries none.
      detail: failure ?? "No reason was recorded.",
      progress: null,
      note: null,
      when: { label: "Failed", at },
    };
  }
  if (outcome === "cache_hit") {
    return {
      tone: "ok",
      title: "Wiki up to date",
      detail: "Nothing to regenerate: the published wiki is current.",
      progress: null,
      note: null,
      when: { label: "Checked", at },
    };
  }
  return {
    tone: "ok",
    title: "Wiki published",
    detail: null,
    progress: null,
    note: null,
    when: { label: "Published", at },
  };
}

/**
 * What a repository's Generation status says: the run going now and its phase; otherwise the
 * newest outcome, from the member's notice when it is newer than the last finished run (an
 * attempt refused before any run was recorded, a quota say, exists only as a notice), else
 * from that run; otherwise, when the entry serves a wiki no run of this Organization's wrote
 * (it was added from its public wiki, without a Generation), that the wiki is published, from
 * `publishedAt`, the served revision's; otherwise that no wiki was ever generated.
 */
export function describeGeneration(
  status: GenerationStatus,
  publishedAt: string | null = null,
): GenerationSummary {
  const { running: run, lastFinished: last, lastNotice: notice } = status;
  if (run !== null) return running(run);

  if (
    notice !== null &&
    (last === null || Date.parse(notice.createdAt) > Date.parse(last.finishedAt))
  ) {
    const { outcome, failure } = notice.payload;
    return finished(outcome, failure?.message ?? null, notice.createdAt);
  }

  if (last === null) {
    if (publishedAt !== null) return finished("published", null, publishedAt);
    return {
      tone: "none",
      title: "No wiki yet",
      detail: null,
      progress: null,
      note: null,
      when: null,
    };
  }
  const outcome = last.status === "succeeded" ? "published" : last.status;
  return finished(outcome, last.failure?.message ?? null, last.finishedAt);
}
