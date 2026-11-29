import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { SignInAgreement } from "@/components/auth/sign-in-agreement";
import { SignInButton } from "@/components/auth/sign-in-button";
import { ClavisMark } from "@/components/brand/logo";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { safeNextPath } from "@/lib/next-path";
import { getOptionalSession } from "@/lib/session";

export const metadata: Metadata = { title: "Sign in · Clavis" };

/**
 * Sign-in. `next` is honoured only as a path on this site (safeNextPath): a user who is
 * already signed in goes straight there, and GitHub brings the others back there. `error` is
 * set by Better Auth when GitHub sign-in failed; its text (and `error_description`) are never
 * shown, only that it failed.
 */
export default async function SignInPage({ searchParams }: PageProps<"/sign-in">) {
  const { next, error } = await searchParams;
  const destination = safeNextPath(next);
  if (await getOptionalSession()) redirect(destination);

  return (
    <div className="mx-auto flex w-full max-w-sm flex-col gap-6 px-4 py-16">
      <Card>
        <CardHeader className="justify-items-center gap-3 text-center">
          <ClavisMark className="h-10 text-primary" />
          <CardTitle>
            <h1 className="text-3xl">Sign in to Clavis</h1>
          </CardTitle>
          <CardDescription>Clavis uses your GitHub account. There is no password.</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col items-center gap-4">
          {error ? (
            <p role="alert" className="text-center text-sm text-destructive">
              Signing in with GitHub did not complete. Try again.
            </p>
          ) : null}
          <SignInButton next={destination} />
          <p className="text-center text-sm text-muted-foreground">
            New to Clavis? Signing in creates your account and its Organization, whose Workspace you
            add repositories to.
          </p>
          <SignInAgreement className="text-center" />
        </CardContent>
      </Card>
      <Link
        href="/"
        className="text-center text-sm text-muted-foreground underline-offset-4 hover:underline"
      >
        Back to Clavis
      </Link>
    </div>
  );
}
