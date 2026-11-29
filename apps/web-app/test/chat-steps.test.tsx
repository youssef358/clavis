import type { ChatRead, ChatStatusData } from "@clavis/shared";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { AnswerSteps } from "@/components/chat/answer-steps";
import {
  NO_STEPS,
  nextSteps,
  readsOf,
  readsSummary,
  stepText,
  type ChatSteps,
} from "@/lib/chat-steps";

const ROUTING: ChatRead = { kind: "wiki", slug: "request-routing", title: "Request routing" };
const ROUTER: ChatRead = { kind: "file", path: "src/router.ts", startLine: 1, endLine: 80 };
const TABLE: ChatRead = { kind: "file", path: "src/table.ts", startLine: 7, endLine: 7 };

/** The steps after `parts`, in order, from the start of an answer. */
function after(...parts: ChatStatusData[]): ChatSteps {
  return parts.reduce(nextSteps, NO_STEPS);
}

const reading = (read: ChatRead): ChatStatusData => ({ phase: "reading", read });

/** The rows of the steps, as their words read. */
function rows(container: HTMLElement): string[] {
  return [...container.querySelectorAll("li")].map((row) => row.textContent);
}

describe("nextSteps", () => {
  it("makes the last part the step under way, and a read done once anything follows it", () => {
    const steps = after(
      { phase: "preparing_source", mode: null },
      { phase: "answering", mode: "source" },
      reading(ROUTING),
      reading(ROUTER),
    );
    expect(steps).toEqual({
      done: [ROUTING],
      now: { kind: "reading", read: ROUTER },
      mode: "source",
    });
    expect(readsOf(steps)).toEqual([ROUTING, ROUTER]);

    // A search ends the read under way, and is never a read itself.
    const searched = nextSteps(steps, { phase: "searching" });
    expect(searched).toEqual({
      done: [ROUTING, ROUTER],
      now: { kind: "searching" },
      mode: "source",
    });
    expect(readsOf(searched)).toEqual([ROUTING, ROUTER]);
    expect(readsOf(nextSteps(searched, reading(TABLE)))).toEqual([ROUTING, ROUTER, TABLE]);
  });

  it("starts with the question on its way", () => {
    expect(NO_STEPS).toEqual({ done: [], now: { kind: "sending" }, mode: null });
    expect(readsOf(NO_STEPS)).toEqual([]);
  });
});

describe("stepText", () => {
  it("says the step under way, as the status region says it", () => {
    expect(stepText(NO_STEPS, false)).toBe("Sending your question…");
    expect(stepText(after({ phase: "preparing_source", mode: null }), false)).toBe(
      "Fetching the code…",
    );
    expect(stepText(after({ phase: "answering", mode: "source" }), false)).toBe(
      "Writing the answer…",
    );
    expect(stepText(after({ phase: "answering", mode: "wiki_only" }), false)).toBe(
      "Answering from the wiki only…",
    );
    expect(stepText(after(reading(ROUTER)), false)).toBe("Reading src/router.ts…");
    expect(stepText(after(reading(ROUTING)), false)).toBe("Reading the wiki page Request routing…");
    expect(stepText(after({ phase: "searching" }), false)).toBe("Searching the code…");
  });

  it("says the answer is being written once its first words have come", () => {
    const source = after({ phase: "answering", mode: "source" }, reading(ROUTER));
    const wikiOnly = after({ phase: "answering", mode: "wiki_only" }, reading(ROUTING));
    expect(stepText(source, true)).toBe("Writing the answer…");
    expect(stepText(wikiOnly, true)).toBe("Answering from the wiki only…");
  });
});

describe("readsSummary", () => {
  it("counts each file and each wiki page once", () => {
    expect(readsSummary([ROUTING, ROUTER, TABLE])).toBe("Read 2 files and 1 wiki page");
    expect(readsSummary([ROUTER, { ...ROUTER, startLine: 81, endLine: 160 }])).toBe("Read 1 file");
    expect(
      readsSummary([ROUTING, ROUTING, { kind: "wiki", slug: "overview", title: "Overview" }]),
    ).toBe("Read 2 wiki pages");
    expect(readsSummary([])).toBeNull();
  });
});

describe("AnswerSteps", () => {
  it("shows six steps at most, the oldest folded into a count", () => {
    const files = Array.from({ length: 8 }, (_, index): ChatRead => ({
      kind: "file",
      path: `src/file-${index + 1}.ts`,
      startLine: 1,
      endLine: 10,
    }));
    const { container } = render(
      <AnswerSteps steps={after(...files.map(reading))} writing={false} />,
    );
    expect(rows(container)).toEqual([
      "and 2 more",
      "Read src/file-3.ts, lines 1–10",
      "Read src/file-4.ts, lines 1–10",
      "Read src/file-5.ts, lines 1–10",
      "Read src/file-6.ts, lines 1–10",
      "Read src/file-7.ts, lines 1–10",
      "Reading src/file-8.ts…",
    ]);
    // A screen reader hears the steps from the chat's status region, not from this list.
    expect(container.querySelector("ol")?.getAttribute("aria-hidden")).toBe("true");
  });

  it("folds into one line once the answer writes, which opens every read again", () => {
    const { container } = render(
      <AnswerSteps steps={after(reading(ROUTING), reading(ROUTER), reading(TABLE))} writing />,
    );
    const fold = screen.getByRole("button", { name: "Read 2 files and 1 wiki page" });
    expect(fold.getAttribute("aria-expanded")).toBe("false");
    expect(rows(container)).toEqual([]);
    fireEvent.click(fold);
    expect(fold.getAttribute("aria-expanded")).toBe("true");
    expect(rows(container)).toEqual([
      "Read the wiki page Request routing",
      "Read src/router.ts, lines 1–80",
      "Read src/table.ts, line 7",
    ]);
  });

  it("shows nothing once the answer writes, when nothing was read", () => {
    const { container } = render(<AnswerSteps steps={after({ phase: "searching" })} writing />);
    expect(container.innerHTML).toBe("");
  });
});
