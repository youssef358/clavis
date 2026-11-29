import "client-only";
import { CHAT_QUESTION_MAX_CHARS } from "@clavis/shared";
import { z } from "zod";

// A question a visitor typed on a public wiki before signing in. Signing in leaves the site for
// GitHub and comes back, so the question waits in the tab's session storage, never in the
// address, under the repository's name: whichever box of that wiki the reader lands on (the
// public page's, or their own Workspace's after the redirect) takes it back.

const PREFIX = "clavis:kept-question:";

const keptQuestion = z.strictObject({
  question: z.string().min(1).max(CHAT_QUESTION_MAX_CHARS),
  withPage: z.boolean(),
  page: z.string(),
});

/** The question, whether the page's chip went with it, and that page's title. */
export type KeptQuestion = z.infer<typeof keptQuestion>;

function keyOf(fullName: string): string {
  return `${PREFIX}${fullName.toLowerCase()}`;
}

/** Keeps `kept` for the repository `fullName` until a box of its wiki takes it. */
export function keepQuestionForSignIn(fullName: string, kept: KeptQuestion): void {
  try {
    sessionStorage.setItem(keyOf(fullName), JSON.stringify(kept));
  } catch {
    // A private window or blocked storage: the visitor signs in without it, as with no question.
  }
}

/**
 * The question kept for `fullName`, once: taking it forgets it. null for none, for a stored value
 * that is not one, and when the storage cannot be read.
 */
export function takeKeptQuestion(fullName: string): KeptQuestion | null {
  try {
    const key = keyOf(fullName);
    const stored = sessionStorage.getItem(key);
    if (stored === null) return null;
    sessionStorage.removeItem(key);
    const parsed = keptQuestion.safeParse(JSON.parse(stored));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
