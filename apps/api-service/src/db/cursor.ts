import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { isUuid } from "./uuid.js";

/**
 * A cursor in a shape no list issues. Both lists share one format, so either
 * accepts the other's. The route answers 400.
 */
export class InvalidCursorError extends Error {
  constructor() {
    super("not a valid cursor");
    this.name = "InvalidCursorError";
  }
}

/**
 * A row's place in a list read newest first by (a time, then an id): the time
 * to the microsecond, in UTC, as `exactUtc` reads it, and the row's uuid.
 */
export interface TimePosition {
  at: string;
  id: string;
}

/** A time as a cursor carries it: UTC, always six fractional digits. */
const CURSOR_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

/**
 * A timestamptz to the microsecond, as Postgres stores it. A Date keeps only
 * milliseconds, and rows written within one millisecond (or a row whose
 * microseconds a millisecond cursor rounds away) would be skipped or listed
 * twice by a cursor built from one.
 */
export function exactUtc(time: SQLWrapper): SQL<string> {
  return sql<string>`to_char(${time} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
}

/** An opaque cursor naming `position`. */
export function encodeCursor(position: TimePosition): string {
  return Buffer.from(`${position.at}|${position.id}`, "utf8").toString("base64url");
}

/**
 * The position a cursor names. Opaque to clients, but it reaches SQL, so both
 * halves are checked: a uuid, and a real instant in the shape `exactUtc`
 * gives. Date.parse rolls 2026-02-31 over to March, which Postgres refuses
 * with an error, so the time must also survive a round trip through Date.
 * Postgres has no year 0 and refuses it as well, so a time before year 1 is
 * refused here. Anything else throws InvalidCursorError.
 */
export function decodeCursor(cursor: string): TimePosition {
  const [at, id, ...rest] = Buffer.from(cursor, "base64url").toString("utf8").split("|");
  if (rest.length > 0 || at === undefined || id === undefined || !CURSOR_TIME.test(at)) {
    throw new InvalidCursorError();
  }
  if (!isUuid(id) || at.startsWith("0000")) throw new InvalidCursorError();
  const instant = Date.parse(at);
  if (Number.isNaN(instant) || new Date(instant).toISOString().slice(0, 19) !== at.slice(0, 19)) {
    throw new InvalidCursorError();
  }
  return { at, id };
}

/** Rows strictly after `position` in a newest-first (time, id) order: that is, older. */
export function olderThan(time: SQLWrapper, id: SQLWrapper, position: TimePosition): SQL {
  return sql`(${time}, ${id}) < (${position.at}::timestamptz, ${position.id}::uuid)`;
}
