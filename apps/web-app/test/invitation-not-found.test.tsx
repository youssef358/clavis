import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import InvitationNotFound from "@/app/invitations/not-found";

describe("the invitations' not-found page", () => {
  it("says what may have happened and leads home, with no frame of its own", () => {
    render(<InvitationNotFound />);
    expect(screen.getByRole("heading", { level: 1, name: "Invitation not found" })).toBeDefined();
    expect(
      screen.getByText(
        "This invitation does not exist, has expired, or has already been answered.",
      ),
    ).toBeDefined();
    expect(screen.getByRole("link", { name: "Back to Clavis" }).getAttribute("href")).toBe("/");
    // The invitations layout draws the header and <main>: this page brings neither.
    expect(screen.queryByRole("banner")).toBeNull();
    expect(screen.queryByRole("main")).toBeNull();
  });
});
