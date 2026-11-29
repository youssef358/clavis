import { afterEach, describe, expect, it, vi } from "vitest";
import { keepQuestionForSignIn, takeKeptQuestion } from "@/lib/kept-question";

afterEach(() => {
  sessionStorage.clear();
  vi.restoreAllMocks();
});

describe("the question kept through sign-in", () => {
  it("is taken back once, by the repository's name in any case", () => {
    keepQuestionForSignIn("Acme/Widgets", {
      question: "Where are routes matched?",
      withPage: false,
      page: "Request routing",
    });
    expect(takeKeptQuestion("acme/widgets")).toEqual({
      question: "Where are routes matched?",
      withPage: false,
      page: "Request routing",
    });
    expect(takeKeptQuestion("acme/widgets")).toBeNull();
  });

  it("is another repository's to take only", () => {
    keepQuestionForSignIn("acme/widgets", { question: "Why?", withPage: true, page: "Overview" });
    expect(takeKeptQuestion("acme/gadgets")).toBeNull();
    expect(takeKeptQuestion("acme/widgets")).not.toBeNull();
  });

  it("gives nothing for a stored value that is not one, and forgets it", () => {
    sessionStorage.setItem("clavis:kept-question:acme/widgets", "{not json");
    expect(takeKeptQuestion("acme/widgets")).toBeNull();
    sessionStorage.setItem("clavis:kept-question:acme/widgets", JSON.stringify({ question: "" }));
    expect(takeKeptQuestion("acme/widgets")).toBeNull();
    // A value without the page it was asked on is not one either.
    sessionStorage.setItem(
      "clavis:kept-question:acme/widgets",
      JSON.stringify({ question: "Why?", withPage: true }),
    );
    expect(takeKeptQuestion("acme/widgets")).toBeNull();
    expect(sessionStorage.length).toBe(0);
  });

  it("keeps and gives nothing when the storage refuses", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    expect(() =>
      keepQuestionForSignIn("acme/widgets", { question: "Why?", withPage: true, page: "Overview" }),
    ).not.toThrow();
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    expect(takeKeptQuestion("acme/widgets")).toBeNull();
  });
});
