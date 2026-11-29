import type { Metadata } from "next";
import Link from "next/link";
import { Button } from "@/components/ui/button";

export const metadata: Metadata = { title: "Invitation not found · Clavis" };

/**
 * What an invitation's page shows when it calls `notFound()` (an invitation that is not the
 * reader's, has expired or was answered): rendered inside the invitations layout, so under the
 * reader's own header, with no frame or `<main>` of its own. Home sends them on to their
 * Workspace, or to the invitations still waiting.
 */
export default function InvitationNotFound() {
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col items-start gap-6 px-4 py-10 md:px-6">
      <div className="flex flex-col gap-2">
        <h1 className="text-3xl">Invitation not found</h1>
        <p className="text-muted-foreground">
          This invitation does not exist, has expired, or has already been answered.
        </p>
      </div>
      <Button asChild variant="outline">
        <Link href="/">Back to Clavis</Link>
      </Button>
    </div>
  );
}
