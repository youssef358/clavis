import type { Metadata } from "next";
import Link from "next/link";
import { SiteShell } from "@/components/site/site-shell";
import { Button } from "@/components/ui/button";

export const metadata: Metadata = { title: "Page not found · Clavis" };

export default function NotFound() {
  return (
    <SiteShell>
      <div className="mx-auto flex w-full max-w-md flex-col items-center gap-4 px-4 py-24 text-center">
        <h1 className="text-4xl">Page not found</h1>
        <p className="text-muted-foreground">
          This page does not exist, or you do not have access to it.
        </p>
        <Button asChild variant="outline">
          <Link href="/">Back to Clavis</Link>
        </Button>
      </div>
    </SiteShell>
  );
}
