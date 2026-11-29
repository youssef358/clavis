import { DrizzleQueryError } from "drizzle-orm";

/** How far down a cause chain a failed query is looked for. */
const MAX_CAUSES = 10;

/**
 * Why a query failed, safe to log, or null when `error` is not a failed query
 * (a DrizzleQueryError, itself or anywhere in its cause chain). A
 * DrizzleQueryError's message and stack quote the query and its parameters, a
 * sealed API key among them when an LLM Configuration was being saved, so
 * neither is used: only the reason the database or the driver gave, on its
 * `cause`.
 */
export function failedQueryReason(error: unknown): string | null {
  let current: unknown = error;
  for (let depth = 0; current instanceof Error && depth < MAX_CAUSES; depth++) {
    if (current instanceof DrizzleQueryError) return reasonOf(current.cause);
    current = current.cause;
  }
  return null;
}

/**
 * The name of the constraint a failed query violated (a unique index, a check, a foreign key),
 * or null when `error` is not a failed query or names none: how a caller tells a lost race on a
 * unique index from any other failure.
 */
export function violatedConstraint(error: unknown): string | null {
  let current: unknown = error;
  for (let depth = 0; current instanceof Error && depth < MAX_CAUSES; depth++) {
    if (current instanceof DrizzleQueryError) {
      const name = (current.cause as { constraint_name?: unknown } | undefined)?.constraint_name;
      return typeof name === "string" ? name : null;
    }
    current = current.cause;
  }
  return null;
}

function reasonOf(cause: unknown): string {
  // A refused connection is an AggregateError with an empty message and one
  // error per address tried (::1, 127.0.0.1).
  if (cause instanceof AggregateError && cause.message === "") {
    return cause.errors
      .map((inner: unknown) => (inner instanceof Error ? inner.message : "unknown error"))
      .join("; ");
  }
  return cause instanceof Error ? cause.message : "the database gave no reason";
}
