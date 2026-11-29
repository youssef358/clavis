import type { GenerationStatus } from "@clavis/shared";
import { CircleAlert, CircleCheck, CircleDashed, LoaderCircle } from "lucide-react";
import { Progress } from "@/components/ui/progress";
import { describeGeneration, type GenerationTone } from "@/lib/generation-summary";
import { formatUtc } from "@/lib/utc-time";
import { cn } from "@/lib/utils";

const ICONS: Record<GenerationTone, typeof CircleCheck> = {
  running: LoaderCircle,
  ok: CircleCheck,
  failed: CircleAlert,
  none: CircleDashed,
};

/** The share of pages written, as the progress bar's value out of 100. */
function percent({ done, total }: { done: number; total: number }): number {
  return total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
}

/**
 * A repository's Generation status in a few words: the phase and pages of the run going now,
 * with the progress bar and the promise of a notification, or the last outcome with its
 * failure's message, or, for a wiki no run wrote, when the served one was published
 * (`publishedAt`). A polite live region: a screen reader hears the status change as the page
 * polls it.
 */
export function GenerationState({
  status,
  publishedAt = null,
}: {
  status: GenerationStatus;
  publishedAt?: string | null;
}) {
  const summary = describeGeneration(status, publishedAt);
  const { progress } = summary;
  const Icon = ICONS[summary.tone];

  return (
    <div className="flex items-start gap-2" aria-live="polite" data-tone={summary.tone}>
      <Icon
        aria-hidden
        className={cn(
          "mt-0.5 size-4 shrink-0",
          summary.tone === "running" && "animate-spin text-muted-foreground",
          summary.tone === "ok" && "text-success",
          summary.tone === "failed" && "text-destructive",
          summary.tone === "none" && "text-muted-foreground",
        )}
      />
      <div className="flex min-w-0 flex-col gap-1">
        <p className="text-sm font-medium">{summary.title}</p>
        {summary.detail ? (
          <p
            className={cn(
              "text-sm",
              summary.tone === "failed" ? "text-destructive" : "text-muted-foreground",
            )}
          >
            {summary.detail}
          </p>
        ) : null}
        {progress ? (
          <Progress
            className="my-1 w-40"
            aria-label="Pages written"
            value={percent(progress)}
            getValueLabel={() => `${progress.done} of ${progress.total} pages`}
          />
        ) : null}
        {summary.note ? <p className="text-sm text-muted-foreground">{summary.note}</p> : null}
        {summary.when ? (
          <p className="text-xs text-muted-foreground">
            {summary.when.label}{" "}
            <time dateTime={summary.when.at}>{formatUtc(summary.when.at)}</time>
          </p>
        ) : null}
      </div>
    </div>
  );
}
