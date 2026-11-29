import type { Metadata } from "next";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { PUBLIC_WIKIS_PATH } from "@/lib/public-wikis";

export const metadata: Metadata = { title: "Page not found · Clavis" };

/**
 * A public wiki that does not exist, inside the public frame (app/wiki/layout.tsx), so a signed-in
 * member keeps their Organization's header. The frame draws the header and <main>; this page
 * brings neither.
 */
export default function PublicWikiNotFound() {
  return (
    <div className="mx-auto flex w-full max-w-md flex-col items-center gap-4 px-4 py-24 text-center">
      <h1 className="text-4xl">Page not found</h1>
      <p className="text-muted-foreground">
        This page does not exist, or you do not have access to it.
      </p>
      <Button asChild variant="outline">
        <Link href={PUBLIC_WIKIS_PATH}>Browse the public wikis</Link>
      </Button>
    </div>
  );
}
