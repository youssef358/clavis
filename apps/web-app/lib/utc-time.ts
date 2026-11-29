const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function twoDigits(value: number): string {
  return String(value).padStart(2, "0");
}

/**
 * An API timestamp (ISO 8601, UTC) as "8 Nov 2026, 10:15 UTC". A Client Component's first
 * render happens on the server, and a date printed differently there and in the browser
 * breaks hydration: so always UTC, and no Intl, whose month names change with the ICU data of
 * each runtime (en-GB's September is "Sep" in some and "Sept" in others). A string that is not
 * a date comes back unchanged.
 */
export function formatUtc(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const time = `${twoDigits(date.getUTCHours())}:${twoDigits(date.getUTCMinutes())}`;
  return `${dayOf(date)}, ${time} UTC`;
}

/** An API timestamp's UTC day, as formatUtc writes it: "8 Nov 2026". A non-date comes back unchanged. */
export function formatUtcDay(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : dayOf(date);
}

function dayOf(date: Date): string {
  return `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
}
