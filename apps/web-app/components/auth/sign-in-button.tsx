"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { authClient } from "@/lib/auth-client";
import { safeNextPath, signInPath } from "@/lib/next-path";
import { cn } from "@/lib/utils";

/**
 * Starts GitHub sign-in through Better Auth. The browser comes back to `next` once signed in,
 * or to /sign-in (which says the attempt failed) when GitHub or Better Auth refuses. Both are
 * relative paths, which Better Auth's callback check accepts and resolves on the public origin.
 * `label` names what signing in is for ("Sign in to add it"); GitHub is named by default.
 */
export function SignInButton({
  next,
  label = "Sign in with GitHub",
  className,
}: {
  next: string;
  label?: string;
  className?: string;
}) {
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);

  async function signIn() {
    const callbackURL = safeNextPath(next);
    setPending(true);
    setFailed(false);
    try {
      const { error } = await authClient.signIn.social({
        provider: "github",
        callbackURL,
        errorCallbackURL: signInPath(callbackURL),
      });
      // On success Better Auth's client sends the browser to GitHub itself.
      if (!error) return;
    } catch {
      // No answer from the API: the same message as a refusal.
    }
    setFailed(true);
    setPending(false);
  }

  return (
    <div className={cn("flex flex-col items-center gap-3", className)}>
      <Button size="lg" disabled={pending} onClick={() => void signIn()}>
        {label}
      </Button>
      {failed ? (
        <p role="alert" className="text-sm text-destructive">
          Could not start signing in with GitHub. Try again.
        </p>
      ) : null}
    </div>
  );
}
