"use client";

import { CopyIcon } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";

/**
 * Copies `path` as a full address on this site, for a member to share a page's public address
 * with someone outside the Organization, and says in a polite status whether it could.
 */
export function CopyAddress({ path }: { path: string }) {
  const [said, setSaid] = useState("");

  async function copy() {
    setSaid("");
    try {
      await navigator.clipboard.writeText(new URL(path, window.location.origin).href);
      setSaid("Copied");
    } catch {
      setSaid("Clavis could not copy the address. Copy it from the link.");
    }
  }

  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <Button
        type="button"
        variant="outline"
        size="sm"
        aria-label="Copy the public address"
        onClick={() => void copy()}
      >
        <CopyIcon aria-hidden />
        Copy
      </Button>
      <span role="status" className="text-xs text-muted-foreground">
        {said}
      </span>
    </span>
  );
}
