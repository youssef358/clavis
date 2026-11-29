import "client-only";
import { authClient } from "@/lib/auth-client";
import { safeNextPath, signInPath } from "@/lib/next-path";

/**
 * api-service's answer (401) when a call needed the member's GitHub sign-in and GitHub would
 * not renew it: only signing in with GitHub again gives a token GitHub accepts.
 */
export const GITHUB_SIGN_IN_EXPIRED = "github_reauth";

/**
 * Signs the member in with GitHub again and brings the browser back to the page it is on, or
 * to /sign-in when GitHub or Better Auth refuses (which sends a signed-in member on to the same
 * page). GitHub does not ask an account that already authorized the login App again, so this is
 * usually a quick redirect, and Better Auth stores the new tokens in the member's account.
 * Resolves true once Better Auth's client is sending the browser to GitHub, false when signing
 * in could not start.
 */
export async function signInWithGithubAgain(): Promise<boolean> {
  const here = safeNextPath(
    `${window.location.pathname}${window.location.search}${window.location.hash}`,
  );
  try {
    const { error } = await authClient.signIn.social({
      provider: "github",
      callbackURL: here,
      errorCallbackURL: signInPath(here),
    });
    return !error;
  } catch {
    // No answer from the API: the caller keeps the API's own message.
    return false;
  }
}
