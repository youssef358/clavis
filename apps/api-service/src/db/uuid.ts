/** Postgres's uuid text form, in either case. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Whether `value` is a uuid as Postgres reads one. An id that arrives in a URL
 * path or a cursor is checked with this first: anything else would reach a
 * uuid column as a Postgres error rather than as "not there".
 */
export function isUuid(value: string): boolean {
  return UUID.test(value);
}
