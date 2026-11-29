import Link from "next/link";
import { formatUtc } from "@/lib/utc-time";
import { CopyAddress } from "./copy-address";

/** Who can read the revision a member is served (wikiSummary.scope). */
const SCOPE_TEXT = {
  public: "The public wiki: anyone can read it.",
  org: "This Organization's own wiki: only its members can read it.",
} as const;

/**
 * Which wiki a member of the Organization reads, and of which commit: the public one, or the
 * Organization's own. With `publicAddress`, a public wiki's address is given as a link with a
 * button that copies it, so a member sent to their own address can still share the public one.
 * Server-safe apart from that button: it renders on the repository page and the wiki pages alike.
 */
export function WikiScope({
  scope,
  commitSha,
  publishedAt,
  publicAddress = null,
}: {
  scope: "public" | "org";
  commitSha: string;
  publishedAt: string;
  publicAddress?: string | null;
}) {
  const address = scope === "public" ? (publicAddress ?? null) : null;

  return (
    <div className="flex flex-col gap-1 text-sm">
      <p>{SCOPE_TEXT[scope]}</p>
      {address ? (
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span>Public address:</span>
          <Link
            href={address}
            className="font-mono wrap-anywhere text-link underline-offset-4 hover:underline"
          >
            {address}
          </Link>
          <CopyAddress path={address} />
        </p>
      ) : null}
      <p className="text-muted-foreground">
        Generated from{" "}
        <code title={commitSha} className="font-mono">
          {commitSha.slice(0, 7)}
        </code>{" "}
        · published <time dateTime={publishedAt}>{formatUtc(publishedAt)}</time>
      </p>
    </div>
  );
}
