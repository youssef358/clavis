import type { ChatRead, ChatSourceMode, ChatStatusData } from "@clavis/shared";

// What an answer is doing while it comes, built from the stream's transient status parts, which
// the chat service sends and never stores: the reads finished so far, and the step under way,
// which is the last part received. A read is told once it is done, so the last read stands for the step under way
// until the next part or the answer's first words. Nothing of it is stored: a chat read again
// shows its answers' Sources only.

/** The step under way. */
export type ChatStep =
  | { kind: "sending" }
  | { kind: "preparing" }
  | { kind: "answering" }
  | { kind: "reading"; read: ChatRead }
  | { kind: "searching" };

export interface ChatSteps {
  /** The reads before the step under way, oldest first. */
  done: ChatRead[];
  now: ChatStep;
  /** What the answer reads, once the `answering` part has said it. */
  mode: ChatSourceMode | null;
}

/** Before the first part: the question is on its way. */
export const NO_STEPS: ChatSteps = { done: [], now: { kind: "sending" }, mode: null };

/** The list shows this many steps at most; the oldest fold into "and n more". */
export const STEPS_SHOWN = 6;

/** The steps once `part` has arrived: a read under way is done when anything follows it. */
export function nextSteps(steps: ChatSteps, part: ChatStatusData): ChatSteps {
  const done = steps.now.kind === "reading" ? [...steps.done, steps.now.read] : steps.done;
  switch (part.phase) {
    case "preparing_source":
      return { ...steps, done, now: { kind: "preparing" } };
    case "answering":
      return { done, now: { kind: "answering" }, mode: part.mode };
    case "reading":
      return { ...steps, done, now: { kind: "reading", read: part.read } };
    case "searching":
      return { ...steps, done, now: { kind: "searching" } };
  }
}

/** Every read so far, the one under way included, oldest first. */
export function readsOf(steps: ChatSteps): ChatRead[] {
  return steps.now.kind === "reading" ? [...steps.done, steps.now.read] : steps.done;
}

/** The lines a file read returned: "line 7" or "lines 1–80", with an en dash. */
export function linesText(read: { startLine: number; endLine: number }): string {
  return read.startLine === read.endLine
    ? `line ${read.startLine}`
    : `lines ${read.startLine}–${read.endLine}`;
}

/** What is said while the answer's text is written: the wiki-only mode says so. */
function writingText(mode: ChatSourceMode | null): string {
  return mode === "wiki_only" ? "Answering from the wiki only…" : "Writing the answer…";
}

/**
 * The step under way in words, as the status region says it: "Fetching the code…",
 * "Reading src/table.ts…", "Searching the code…"; "Writing the answer…" once the answer's
 * first words have come (`writing`), whatever the last part was.
 */
export function stepText(steps: ChatSteps, writing: boolean): string {
  if (writing) return writingText(steps.mode);
  const { now } = steps;
  switch (now.kind) {
    case "sending":
      return "Sending your question…";
    case "preparing":
      return "Fetching the code…";
    case "answering":
      return writingText(steps.mode);
    case "reading":
      return now.read.kind === "file"
        ? `Reading ${now.read.path}…`
        : `Reading the wiki page ${now.read.title}…`;
    case "searching":
      return "Searching the code…";
  }
}

function counted(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/**
 * The folded steps in one line, counting each file and each wiki page once: "Read 2 files and
 * 1 wiki page". Null when nothing was read.
 */
export function readsSummary(reads: readonly ChatRead[]): string | null {
  const files = new Set(reads.flatMap((read) => (read.kind === "file" ? [read.path] : [])));
  const pages = new Set(reads.flatMap((read) => (read.kind === "wiki" ? [read.slug] : [])));
  const parts = [
    ...(files.size > 0 ? [counted(files.size, "file", "files")] : []),
    ...(pages.size > 0 ? [counted(pages.size, "wiki page", "wiki pages")] : []),
  ];
  return parts.length === 0 ? null : `Read ${parts.join(" and ")}`;
}
