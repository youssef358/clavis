import { REFRESH_INTERVAL_HOURS_MAX } from "@clavis/shared";

/** How often Clavis checks a public repository for new commits, the same for every Organization. */
export const PUBLIC_REFRESH_DAYS = 7;

/** What a private schedule costs the Organization, said once under its settings. */
export const SCHEDULE_COST_TEXT =
  "Each refresh that finds new commits counts toward the 100 Generations a day and, on " +
  "Clavis's key, the $5 daily budget.";

/** Why a private schedule paused, by the reason the dispatcher recorded. */
const PAUSE_REASONS: Record<string, string> = {
  source_unavailable: "Clavis can no longer read the repository",
  repo_too_large: "the repository is now too large to document",
  repo_replaced: "its name now belongs to another repository",
};

/** The words for a pause reason, or undefined for one this build does not know. */
export function pauseReasonText(reason: string): string | undefined {
  return PAUSE_REASONS[reason];
}

/** The unit an admin counts an interval in. */
export type IntervalUnit = "hours" | "days";

const HOURS_PER_DAY = 24;

/** A schedule's interval in words: "Off", "Every hour", "Every 6 hours", "Every day", "Every 3 days". */
export function intervalText(intervalHours: number | null): string {
  if (intervalHours === null) return "Off";
  const { unit, count } = splitInterval(intervalHours);
  const one = unit === "days" ? "day" : "hour";
  return count === 1 ? `Every ${one}` : `Every ${count} ${unit}`;
}

/** An interval as the form shows it: in days when it is a whole number of them. */
export function splitInterval(intervalHours: number): { unit: IntervalUnit; count: number } {
  return intervalHours % HOURS_PER_DAY === 0
    ? { unit: "days", count: intervalHours / HOURS_PER_DAY }
    : { unit: "hours", count: intervalHours };
}

/**
 * The hours a count of `unit` makes, or null when it is not a whole number of at least 1 or
 * goes past the longest interval (90 days).
 */
export function intervalHoursOf(unit: IntervalUnit, count: string): number | null {
  const parsed = Number(count.trim());
  if (count.trim() === "" || !Number.isInteger(parsed) || parsed < 1) return null;
  const hours = unit === "days" ? parsed * HOURS_PER_DAY : parsed;
  return hours <= REFRESH_INTERVAL_HOURS_MAX ? hours : null;
}
