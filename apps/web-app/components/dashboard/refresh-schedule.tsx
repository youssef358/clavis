"use client";

import { refreshSchedule as refreshScheduleSchema, type RefreshSchedule } from "@clavis/shared";
import { type FormEvent, useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { clientSend } from "@/lib/api/client";
import { failureMessage } from "@/lib/api/errors";
import {
  type IntervalUnit,
  intervalHoursOf,
  intervalText,
  pauseReasonText,
  PUBLIC_REFRESH_DAYS,
  SCHEDULE_COST_TEXT,
  splitInterval,
} from "@/lib/refresh-schedule";
import { formatUtc } from "@/lib/utc-time";
import { refreshScheduleApiPath } from "@/lib/workspace";

type PrivateSchedule = Extract<RefreshSchedule, { kind: "private" }>;

const SELECT =
  "h-8 rounded-lg border border-input bg-transparent px-2.5 text-sm outline-hidden transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:opacity-50 dark:bg-input/30";

const INVALID_INTERVAL = "Enter a whole number: from 1 to 2160 hours, or from 1 to 90 days.";

/** A public repository's schedule is Clavis's own: one line, the same for every member. */
function PublicSchedule({ schedule }: { schedule: Extract<RefreshSchedule, { kind: "public" }> }) {
  const next = schedule.nextDueAt ? ` Next check: ${formatUtc(schedule.nextDueAt)}.` : "";
  return (
    <p className="text-sm text-muted-foreground">
      Clavis checks this repository for new commits every {PUBLIC_REFRESH_DAYS} days.{next}
    </p>
  );
}

/** What every member sees of a private schedule: how often, and the next and last check. */
function ScheduleSummary({ schedule }: { schedule: PrivateSchedule }) {
  return (
    <dl
      aria-label="Current automatic refresh"
      className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-1 text-sm"
    >
      <dt className="text-muted-foreground">Schedule</dt>
      <dd>{intervalText(schedule.intervalHours)}</dd>
      {schedule.intervalHours !== null && schedule.pausedReason === null && schedule.nextDueAt ? (
        <>
          <dt className="text-muted-foreground">Next check</dt>
          <dd>{formatUtc(schedule.nextDueAt)}</dd>
        </>
      ) : null}
      <dt className="text-muted-foreground">Last check</dt>
      <dd>{schedule.lastCheckedAt ? formatUtc(schedule.lastCheckedAt) : "Not yet"}</dd>
    </dl>
  );
}

/**
 * How a repository's wiki is refreshed without anyone asking. A public repository: Clavis's own
 * weekly check, read-only. A private one: the Organization's schedule, which every member sees
 * and an admin (`canManage`) sets, changes, turns off or resumes once it paused. api-service
 * decides; a refusal arrives with its own sentence.
 */
export function RefreshScheduleSettings({
  orgId,
  repoId,
  fullName,
  initial,
  canManage,
}: {
  orgId: string;
  repoId: string;
  fullName: string;
  initial: RefreshSchedule;
  canManage: boolean;
}) {
  const startHours = initial.kind === "private" ? initial.intervalHours : null;
  const shown =
    startHours === null ? { unit: "days" as const, count: 1 } : splitInterval(startHours);
  const [schedule, setSchedule] = useState(initial);
  const [unit, setUnit] = useState<IntervalUnit | "off">(startHours === null ? "off" : shown.unit);
  const [count, setCount] = useState(String(shown.count));
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const id = useId();

  if (schedule.kind === "public") return <PublicSchedule schedule={schedule} />;

  async function send(intervalHours: number | null, done: string) {
    setError(null);
    setNotice(null);
    setPending(true);
    try {
      const saved = await clientSend(
        "PUT",
        refreshScheduleApiPath(orgId, repoId),
        { intervalHours },
        refreshScheduleSchema,
      );
      setSchedule(saved);
      setNotice(done);
    } catch (caught) {
      setError(failureMessage(caught, "Saving failed. Try again."));
    } finally {
      setPending(false);
    }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (unit === "off") {
      void send(null, "Automatic refresh is off.");
      return;
    }
    const intervalHours = intervalHoursOf(unit, count);
    if (intervalHours === null) {
      setNotice(null);
      setError(INVALID_INTERVAL);
      return;
    }
    void send(intervalHours, "Saved.");
  }

  const why = schedule.pausedReason === null ? null : pauseReasonText(schedule.pausedReason);

  return (
    <div className="flex flex-col gap-4">
      <ScheduleSummary schedule={schedule} />
      {schedule.pausedReason !== null ? (
        <div className="flex flex-col items-start gap-2 rounded-lg border p-3">
          <p className="text-sm">
            {why ? `Paused: ${why}.` : "Paused."}{" "}
            {canManage
              ? "Resume it once that is fixed: the next check runs within the hour."
              : "An admin can resume it once that is fixed."}
          </p>
          {canManage && schedule.intervalHours !== null ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={pending}
              aria-label={`Resume automatic refresh of ${fullName}`}
              onClick={() => void send(schedule.intervalHours, "Resumed.")}
            >
              Resume
            </Button>
          ) : null}
        </div>
      ) : null}
      {canManage ? (
        <form
          className="flex flex-wrap items-end gap-2"
          noValidate
          onSubmit={(event) => save(event)}
        >
          <div className="flex flex-col gap-2">
            <Label htmlFor={`${id}-unit`}>How often</Label>
            <select
              id={`${id}-unit`}
              className={SELECT}
              value={unit}
              disabled={pending}
              onChange={(event) => {
                const value = event.target.value;
                setUnit(value === "hours" || value === "days" ? value : "off");
              }}
            >
              <option value="off">Off</option>
              <option value="hours">Every N hours</option>
              <option value="days">Every N days</option>
            </select>
          </div>
          {unit !== "off" ? (
            <div className="flex flex-col gap-2">
              <Label htmlFor={`${id}-count`}>{unit === "days" ? "Days" : "Hours"}</Label>
              <Input
                id={`${id}-count`}
                className="w-24"
                inputMode="numeric"
                value={count}
                disabled={pending}
                aria-invalid={error === INVALID_INTERVAL || undefined}
                onChange={(event) => setCount(event.target.value)}
              />
            </div>
          ) : null}
          <Button type="submit" disabled={pending}>
            Save
          </Button>
        </form>
      ) : (
        <p className="text-sm text-muted-foreground">Only admins can change it.</p>
      )}
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {notice ? (
        <p role="status" className="text-sm text-muted-foreground">
          {notice}
        </p>
      ) : null}
      <p className="text-sm text-muted-foreground">{SCHEDULE_COST_TEXT}</p>
    </div>
  );
}
