import "client-only";

// A question asked from a wiki page's box, waiting for the chat it started to open and send it.
// It never goes into the address: the box opens the chat with a client-side navigation, so the
// chat finds it here, in this tab's memory. A reload in between forgets it.

const waiting = new Map<string, string>();

/** Keeps `question` for the chat `sessionId`, which sends it as it opens. */
export function keepQuestion(sessionId: string, question: string): void {
  waiting.set(sessionId, question);
}

/** The question waiting for the chat `sessionId`, once: taking it forgets it. */
export function takeQuestion(sessionId: string): string | null {
  const question = waiting.get(sessionId) ?? null;
  waiting.delete(sessionId);
  return question;
}
