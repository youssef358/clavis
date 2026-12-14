import { refreshSchedule, type RefreshSchedule } from "@clavis/shared";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { RefreshScheduleSettings } from "@/components/dashboard/refresh-schedule";
import { ApiError } from "@/lib/api/errors";
import { intervalHoursOf, intervalText, splitInterval } from "@/lib/refresh-schedule";

// The settings write through the web-app's client; the fake answers as api-service's PUT of a
// refresh schedule does.
const api = vi.hoisted(() => ({ clientGet: vi.fn(), clientSend: vi.fn() }));
vi.mock("@/lib/api/client", () => api);

const PATH = "/api/orgs/org_b/repos/repo_1/refresh-schedule";
const COST =
  "Each refresh that finds new commits counts toward the 100 Generations a day and, on " +
  "Clavis's key, the $5 daily budget.";
const NEXT = "2026-11-14T09:00:00.000Z";
const LAST = "2026-11-13T09:00:00.000Z";

function privateSchedule(fields: Partial<Extract<RefreshSchedule, { kind: "private" }>> = {}) {
  return refreshSchedule.parse({
    kind: "private",
    intervalHours: 24,
    nextDueAt: NEXT,
    lastCheckedAt: LAST,
    pausedReason: null,
    ...fields,
  });
}

function show(initial: RefreshSchedule, canManage: boolean) {
  render(
    <RefreshScheduleSettings
      orgId="org_b"
      repoId="repo_1"
      fullName="acme/ledger"
      initial={initial}
      canManage={canManage}
    />,
  );
}

function summary(): string | null {
  return screen.getByLabelText("Current automatic refresh").textContent;
}

beforeEach(() => {
  api.clientSend.mockReset();
});

describe("intervalText, splitInterval and intervalHoursOf", () => {
  it("say an interval in hours, or in days when it is a whole number of them", () => {
    expect([null, 1, 6, 24, 72, 2160].map(intervalText)).toEqual([
      "Off",
      "Every hour",
      "Every 6 hours",
      "Every day",
      "Every 3 days",
      "Every 90 days",
    ]);
    expect(splitInterval(36)).toEqual({ unit: "hours", count: 36 });
    expect(splitInterval(48)).toEqual({ unit: "days", count: 2 });
  });

  it("read a whole count from 1 hour to 90 days, and nothing else", () => {
    expect(intervalHoursOf("hours", "12")).toBe(12);
    expect(intervalHoursOf("days", " 3 ")).toBe(72);
    expect(intervalHoursOf("days", "90")).toBe(2160);
    for (const [unit, count] of [
      ["days", "91"],
      ["hours", "2161"],
      ["hours", "0"],
      ["hours", "1.5"],
      ["hours", ""],
      ["days", "two"],
    ] as const) {
      expect(intervalHoursOf(unit, count)).toBeNull();
    }
  });
});

describe("RefreshScheduleSettings, a public repository", () => {
  it("says Clavis checks it every 7 days, with the next check, and offers no setting", () => {
    show({ kind: "public", nextDueAt: "2026-11-20T09:00:00.000Z", lastCheckedAt: LAST }, true);
    expect(
      screen.getByText(
        "Clavis checks this repository for new commits every 7 days. Next check: 20 Nov 2026, 09:00 UTC.",
      ),
    ).toBeDefined();
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByText(COST)).toBeNull();
  });
});

describe("RefreshScheduleSettings for a member", () => {
  it("shows the schedule, the next and last check, and the cost, read-only", () => {
    show(privateSchedule(), false);
    expect(summary()).toBe(
      "ScheduleEvery dayNext check14 Nov 2026, 09:00 UTCLast check13 Nov 2026, 09:00 UTC",
    );
    expect(screen.getByText("Only admins can change it.")).toBeDefined();
    expect(screen.getByText(COST)).toBeDefined();
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByRole("combobox")).toBeNull();
  });

  it("shows a schedule that is off", () => {
    show(privateSchedule({ intervalHours: null, nextDueAt: null, lastCheckedAt: null }), false);
    expect(summary()).toBe("ScheduleOffLast checkNot yet");
  });

  it("says why a schedule paused, and that an admin resumes it", () => {
    show(privateSchedule({ pausedReason: "source_unavailable" }), false);
    expect(
      screen.getByText(
        "Paused: Clavis can no longer read the repository. An admin can resume it once that is fixed.",
      ),
    ).toBeDefined();
    expect(summary()).not.toContain("Next check");
    expect(screen.queryByRole("button", { name: /Resume/ })).toBeNull();
  });
});

describe("RefreshScheduleSettings for an admin", () => {
  it("sets a schedule in days and shows what api-service saved", async () => {
    show(privateSchedule({ intervalHours: null, nextDueAt: null, lastCheckedAt: null }), true);
    const saved = privateSchedule({ intervalHours: 72, lastCheckedAt: null });
    api.clientSend.mockResolvedValue(saved);

    fireEvent.change(screen.getByLabelText("How often"), { target: { value: "days" } });
    fireEvent.change(screen.getByLabelText("Days"), { target: { value: "3" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByRole("status")).toHaveProperty("textContent", "Saved.");
    expect(api.clientSend).toHaveBeenCalledWith(
      "PUT",
      PATH,
      { intervalHours: 72 },
      refreshSchedule,
    );
    expect(summary()).toBe("ScheduleEvery 3 daysNext check14 Nov 2026, 09:00 UTCLast checkNot yet");
  });

  it("starts from the saved interval, and turns the schedule off", async () => {
    show(privateSchedule({ intervalHours: 6 }), true);
    expect(screen.getByLabelText<HTMLSelectElement>("How often").value).toBe("hours");
    expect(screen.getByLabelText<HTMLInputElement>("Hours").value).toBe("6");
    api.clientSend.mockResolvedValue(privateSchedule({ intervalHours: null, nextDueAt: null }));

    fireEvent.change(screen.getByLabelText("How often"), { target: { value: "off" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByRole("status")).toHaveProperty(
      "textContent",
      "Automatic refresh is off.",
    );
    expect(api.clientSend).toHaveBeenCalledWith(
      "PUT",
      PATH,
      { intervalHours: null },
      refreshSchedule,
    );
  });

  it("refuses an interval past 90 days before sending anything", () => {
    show(privateSchedule(), true);

    fireEvent.change(screen.getByLabelText("Days"), { target: { value: "91" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(screen.getByRole("alert").textContent).toBe(
      "Enter a whole number: from 1 to 2160 hours, or from 1 to 90 days.",
    );
    expect(api.clientSend).not.toHaveBeenCalled();
  });

  it("resumes a paused schedule at the interval it had", async () => {
    show(privateSchedule({ pausedReason: "repo_too_large" }), true);
    expect(
      screen.getByText(
        "Paused: the repository is now too large to document. Resume it once that is fixed: the next check runs within the hour.",
      ),
    ).toBeDefined();
    api.clientSend.mockResolvedValue(privateSchedule());

    fireEvent.click(
      screen.getByRole("button", { name: "Resume automatic refresh of acme/ledger" }),
    );

    expect(await screen.findByRole("status")).toHaveProperty("textContent", "Resumed.");
    expect(api.clientSend).toHaveBeenCalledWith(
      "PUT",
      PATH,
      { intervalHours: 24 },
      refreshSchedule,
    );
    expect(screen.queryByText(/Paused/)).toBeNull();
  });

  it("shows api-service's sentence when it refuses", async () => {
    show(privateSchedule(), true);
    api.clientSend.mockRejectedValue(
      new ApiError(403, "forbidden_role", "Only an admin of this Organization can change it."),
    );

    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect((await screen.findByRole("alert")).textContent).toBe(
      "Only an admin of this Organization can change it.",
    );
  });
});
