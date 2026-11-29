import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CopyAddress } from "@/components/wiki/copy-address";

afterEach(() => {
  Reflect.deleteProperty(navigator, "clipboard");
});

/** jsdom has no clipboard: the test gives navigator one. */
function stubClipboard(writeText: (text: string) => Promise<void>) {
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
}

describe("CopyAddress", () => {
  it("copies the full address on this site and says so", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    stubClipboard(writeText);
    render(<CopyAddress path="/wiki/acme/widgets/architecture" />);
    fireEvent.click(screen.getByRole("button", { name: "Copy the public address" }));
    expect((await screen.findByRole("status")).textContent).toBe("Copied");
    expect(writeText).toHaveBeenCalledWith(
      `${window.location.origin}/wiki/acme/widgets/architecture`,
    );
  });

  it("says when it could not copy", async () => {
    stubClipboard(() => Promise.reject(new DOMException("denied", "NotAllowedError")));
    render(<CopyAddress path="/wiki/acme/widgets" />);
    fireEvent.click(screen.getByRole("button", { name: "Copy the public address" }));
    expect(
      await screen.findByText("Clavis could not copy the address. Copy it from the link."),
    ).toBeDefined();
  });
});
