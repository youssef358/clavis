import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { GenerationState } from "@/components/dashboard/generation-state";
import { RUNNING_NOTE, describeGeneration } from "@/lib/generation-summary";
import { formatUtc } from "@/lib/utc-time";
import { T0, T1, T2, finished, notice, running, status } from "./helpers/workspace";

describe("describeGeneration", () => {
  it("names the phase of the run going now, and says a notification will come", () => {
    expect(RUNNING_NOTE).toBe("Clavis notifies you when the wiki is published.");
    expect(describeGeneration(status({ running: running("preparing", null, "add") }))).toEqual({
      tone: "running",
      title: "Generating the wiki",
      detail: "Reading the repository and planning the pages.",
      progress: null,
      note: RUNNING_NOTE,
      when: { label: "Started", at: T1 },
    });
    expect(describeGeneration(status({ running: running("pages", [3, 14]) }))).toEqual({
      tone: "running",
      title: "Refreshing the wiki",
      detail: "Writing pages: 3 of 14 done.",
      progress: { done: 3, total: 14 },
      note: RUNNING_NOTE,
      when: { label: "Started", at: T1 },
    });
    expect(describeGeneration(status({ running: running("finishing", [12, 14]) }))).toMatchObject({
      tone: "running",
      detail: "Checking the pages and publishing the wiki.",
      progress: null,
      note: RUNNING_NOTE,
    });
  });

  it("puts the run going now before any earlier outcome", () => {
    const summary = describeGeneration(
      status({
        running: running("preparing"),
        lastFinished: finished("failed"),
        lastNotice: notice("failed"),
      }),
    );
    expect(summary.tone).toBe("running");
  });

  it("reports the last finished run: published, up to date, or failed with its reason", () => {
    expect(describeGeneration(status({ lastFinished: finished("succeeded") }))).toEqual({
      tone: "ok",
      title: "Wiki published",
      detail: null,
      progress: null,
      note: null,
      when: { label: "Published", at: T0 },
    });
    expect(describeGeneration(status({ lastFinished: finished("cache_hit") }))).toMatchObject({
      tone: "ok",
      title: "Wiki up to date",
      note: null,
      when: { label: "Checked", at: T0 },
    });
    expect(describeGeneration(status({ lastFinished: finished("failed") }))).toEqual({
      tone: "failed",
      title: "The last generation failed",
      detail: "The repository could not be cloned.",
      progress: null,
      note: null,
      when: { label: "Failed", at: T0 },
    });
  });

  it("says so when a failed run recorded no reason (runs from before 0012)", () => {
    expect(describeGeneration(status({ lastFinished: finished("failed", T0, null) })).detail).toBe(
      "No reason was recorded.",
    );
  });

  it("reports a refused attempt, which only a notice newer than the last run records", () => {
    const refused = status({
      lastFinished: finished("succeeded", T0),
      lastNotice: notice("failed", T2),
    });
    expect(describeGeneration(refused)).toEqual({
      tone: "failed",
      title: "The last generation failed",
      detail: "This organization used its generations for today. Try again tomorrow.",
      progress: null,
      note: null,
      when: { label: "Failed", at: T2 },
    });
    expect(describeGeneration(status({ lastNotice: notice("failed", T2) })).tone).toBe("failed");
  });

  it("goes by the last run when the notice is not newer", () => {
    const older = status({
      lastFinished: finished("succeeded", T2),
      lastNotice: notice("failed", T1),
    });
    expect(describeGeneration(older).title).toBe("Wiki published");
    const same = status({
      lastFinished: finished("failed", T2),
      lastNotice: notice("published", T2),
    });
    expect(describeGeneration(same).tone).toBe("failed");
  });

  it("reads a published or up-to-date notice like the run it reports", () => {
    expect(describeGeneration(status({ lastNotice: notice("published", T2) }))).toMatchObject({
      tone: "ok",
      title: "Wiki published",
      when: { label: "Published", at: T2 },
    });
    expect(describeGeneration(status({ lastNotice: notice("cache_hit", T2) })).title).toBe(
      "Wiki up to date",
    );
  });

  it("says when no wiki was ever generated", () => {
    expect(describeGeneration(status())).toEqual({
      tone: "none",
      title: "No wiki yet",
      detail: null,
      progress: null,
      note: null,
      when: null,
    });
    expect(describeGeneration(status(), null).title).toBe("No wiki yet");
  });

  it("says a wiki no run wrote is published, from when it was: one added from its public wiki", () => {
    expect(describeGeneration(status(), T1)).toEqual({
      tone: "ok",
      title: "Wiki published",
      detail: null,
      progress: null,
      note: null,
      when: { label: "Published", at: T1 },
    });
  });

  it("goes by a finished run, or the run going now, before the served wiki's date", () => {
    expect(describeGeneration(status({ lastFinished: finished("cache_hit", T0) }), T1)).toEqual({
      tone: "ok",
      title: "Wiki up to date",
      detail: "Nothing to regenerate: the published wiki is current.",
      progress: null,
      note: null,
      when: { label: "Checked", at: T0 },
    });
    expect(describeGeneration(status({ lastFinished: finished("failed", T0) }), T1).tone).toBe(
      "failed",
    );
    expect(describeGeneration(status({ running: running("preparing") }), T0).tone).toBe("running");
  });

  it("goes by a notice, when no run finished, before the served wiki's date", () => {
    expect(describeGeneration(status({ lastNotice: notice("failed", T2) }), T1)).toMatchObject({
      tone: "failed",
      title: "The last generation failed",
      when: { label: "Failed", at: T2 },
    });
  });
});

describe("formatUtc", () => {
  it("writes the time in UTC, the same on the server and in the browser", () => {
    expect(formatUtc("2026-11-08T09:05:00.000Z")).toBe("8 Nov 2026, 09:05 UTC");
    expect(formatUtc("2026-01-31T23:59:59.999Z")).toBe("31 Jan 2026, 23:59 UTC");
    // Not "Sept", as Intl's en-GB says under recent ICU data (Node 24) and not under older.
    expect(formatUtc("2026-09-01T00:05:00.000Z")).toBe("1 Sep 2026, 00:05 UTC");
    expect(formatUtc("not a date")).toBe("not a date");
  });
});

describe("GenerationState", () => {
  it("shows the pages written so far on the brand's progress bar, named and counted", () => {
    render(<GenerationState status={status({ running: running("pages", [3, 14]) })} />);
    expect(screen.getByText("Refreshing the wiki")).toBeDefined();
    expect(screen.getByText("Writing pages: 3 of 14 done.")).toBeDefined();
    const progress = screen.getByRole("progressbar", { name: "Pages written" });
    // Radix's progress bar, not the native element, which ignored the brand's colour.
    expect(progress.tagName).not.toBe("PROGRESS");
    expect(progress.getAttribute("aria-valuetext")).toBe("3 of 14 pages");
    expect(progress.getAttribute("aria-valuenow")).toBe("21");
    expect(progress.getAttribute("aria-valuemax")).toBe("100");
    expect(screen.getByText("Clavis notifies you when the wiki is published.")).toBeDefined();
    expect(screen.getByText("8 Nov 2026, 09:05 UTC").getAttribute("datetime")).toBe(T1);
  });

  it("says a notification will come while the run has no page count yet", () => {
    render(<GenerationState status={status({ running: running("preparing") })} />);
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(screen.getByText("Clavis notifies you when the wiki is published.")).toBeDefined();
  });

  it("says a wiki no run wrote is published, with when it was", () => {
    render(<GenerationState status={status()} publishedAt={T0} />);
    expect(screen.getByText("Wiki published")).toBeDefined();
    expect(screen.getByText("8 Nov 2026, 09:00 UTC").getAttribute("datetime")).toBe(T0);
    expect(screen.queryByText("No wiki yet")).toBeNull();
  });

  it("shows a failure's message, and is a live region", () => {
    const { container } = render(
      <GenerationState status={status({ lastFinished: finished("failed") })} />,
    );
    expect(screen.getByText("The last generation failed")).toBeDefined();
    expect(screen.getByText("The repository could not be cloned.")).toBeDefined();
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(screen.queryByText("Clavis notifies you when the wiki is published.")).toBeNull();
    expect(container.querySelector("[aria-live=polite]")?.getAttribute("data-tone")).toBe("failed");
  });
});
