import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SignInButton } from "@/components/auth/sign-in-button";

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));

// Better Auth's browser client: each call resolves to { data, error } as better-fetch does.
const authClient = vi.hoisted(() => ({ signIn: { social: vi.fn() } }));
vi.mock("@/lib/auth-client", () => ({ authClient }));

beforeEach(() => {
  vi.clearAllMocks();
});

describe("SignInButton", () => {
  it("starts GitHub sign-in, coming back to next, or to /sign-in on failure", async () => {
    authClient.signIn.social.mockResolvedValue({
      data: { url: "https://github.com/x", redirect: true },
      error: null,
    });
    render(<SignInButton next="/workspace" />);
    fireEvent.click(screen.getByRole("button", { name: "Sign in with GitHub" }));
    await waitFor(() => expect(authClient.signIn.social).toHaveBeenCalledOnce());
    expect(authClient.signIn.social).toHaveBeenCalledWith({
      provider: "github",
      callbackURL: "/workspace",
      errorCallbackURL: "/sign-in?next=%2Fworkspace",
    });
    // Better Auth's client sends the browser to GitHub itself; the button just waits.
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "Sign in with GitHub" }).disabled,
    ).toBe(true);
  });

  it("never hands Better Auth a callback off the site", async () => {
    authClient.signIn.social.mockResolvedValue({ data: { url: "u", redirect: true }, error: null });
    render(<SignInButton next="//evil.example" />);
    fireEvent.click(screen.getByRole("button", { name: "Sign in with GitHub" }));
    await waitFor(() => expect(authClient.signIn.social).toHaveBeenCalledOnce());
    expect(authClient.signIn.social).toHaveBeenCalledWith(
      expect.objectContaining({ callbackURL: "/", errorCallbackURL: "/sign-in" }),
    );
  });

  it("says so when sign-in could not start, and lets the user try again", async () => {
    authClient.signIn.social
      .mockResolvedValueOnce({ data: null, error: { status: 500, statusText: "Error" } })
      .mockRejectedValueOnce(new TypeError("Failed to fetch"));
    render(<SignInButton next="/" />);
    for (let attempt = 0; attempt < 2; attempt++) {
      fireEvent.click(screen.getByRole("button", { name: "Sign in with GitHub" }));
      expect((await screen.findByRole("alert")).textContent).toBe(
        "Could not start signing in with GitHub. Try again.",
      );
    }
    expect(authClient.signIn.social).toHaveBeenCalledTimes(2);
  });
});
