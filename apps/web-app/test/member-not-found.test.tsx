import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import MemberNotFound from "@/app/(member)/not-found";

describe("a member's not-found page", () => {
  it("says so inside the member's frame, and leads back to the Workspace", () => {
    render(<MemberNotFound />);
    expect(screen.getByRole("heading", { level: 1, name: "Page not found" })).toBeDefined();
    expect(
      screen.getByText("This page does not exist in this organization, or you cannot see it."),
    ).toBeDefined();
    const back = screen.getByRole("link", { name: "Back to the Workspace" });
    expect(back.getAttribute("href")).toBe("/workspace");
    // The member's layout draws the header and <main>: this page brings neither.
    expect(screen.queryByRole("banner")).toBeNull();
    expect(screen.queryByRole("main")).toBeNull();
  });
});
