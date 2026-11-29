"use client";

import {
  accountMoved,
  confirmsName,
  type InvitationForYou,
  type InvitationReview,
} from "@clavis/shared";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { type FormEvent, useEffect, useId, useRef, useState, useTransition } from "react";
import { InventoryList } from "@/components/settings/organization-settings";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { clientSend } from "@/lib/api/client";
import { ApiError, failureMessage } from "@/lib/api/errors";
import {
  accountInvitationApiPath,
  expiryText,
  invitationPath,
  invitationText,
  membersPath,
} from "@/lib/members";
import { withSuggestion, workspacePath } from "@/lib/workspace";

/**
 * Refusals that show what the page says is no longer so (what accepting does has changed): the
 * page is read again, and the refusal stays.
 */
const STALE_CODES = new Set(["outcome_changed", "confirmation_required", "last_admin"]);

/** A button that runs a call: it stays focusable while the call is in flight. */
const PENDING_BUTTON = "min-w-0 max-w-full aria-disabled:opacity-50";

/** Declines an invitation; then the account's Organization after, null while others wait. */
async function decline(invitationId: string) {
  return clientSend(
    "POST",
    `${accountInvitationApiPath(invitationId)}/decline`,
    undefined,
    accountMoved,
  );
}

/** Accepts one; `confirm` is the name of the Organization accepting deletes, when it does. */
async function accept(invitationId: string, confirm?: string) {
  return clientSend(
    "POST",
    `${accountInvitationApiPath(invitationId)}/accept`,
    confirm === undefined ? {} : { confirm },
    accountMoved,
  );
}

/** What a row says when it is answered: the invitation, the answer, and where it is going. */
type Answer = (invitation: InvitationForYou, kind: "accept" | "decline") => void;

/** The one refusal of the list: which invitation it concerns, and what it says. */
type Refusal = { id: string; text: string };

/**
 * An invitation for someone who already has an Organization: who invited them where, when it
 * expires, Decline, and "Review and accept", which says what accepting does before anything
 * changes. `suggested` is the repository the reader asked to add, kept through the review.
 */
function BannerRow({
  invitation,
  suggested,
  busy,
  error,
  onAnswer,
}: {
  invitation: InvitationForYou;
  suggested: string;
  busy: boolean;
  error: string | null;
  onAnswer: Answer;
}) {
  return (
    <li>
      <section
        aria-label={`Invitation to ${invitation.organizationName}`}
        className="flex flex-col gap-3 rounded-lg bg-secondary p-4 text-secondary-foreground sm:flex-row sm:flex-wrap sm:items-center"
      >
        <p className="min-w-0 flex-1 text-sm wrap-anywhere">
          <strong className="font-semibold">{invitationText(invitation)}</strong>{" "}
          {expiryText(invitation)}
        </p>
        <span className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className={PENDING_BUTTON}
            aria-disabled={busy || undefined}
            onClick={() => onAnswer(invitation, "decline")}
          >
            Decline
          </Button>
          <Button asChild variant="outline" size="sm" className="min-w-0 max-w-full">
            <Link href={invitationPath(invitation.id, suggested)}>Review and accept</Link>
          </Button>
        </span>
        {error ? (
          <p role="alert" className="text-sm text-destructive wrap-anywhere sm:basis-full">
            {error}
          </p>
        ) : null}
      </section>
    </li>
  );
}

/**
 * One invitation for someone new, at their first sign-in, before any Organization is made for
 * them: Accept makes them a member; declining every one makes their own Organization.
 */
function FirstRow({
  invitation,
  busy,
  error,
  onAnswer,
}: {
  invitation: InvitationForYou;
  busy: boolean;
  error: string | null;
  onAnswer: Answer;
}) {
  return (
    <li className="flex flex-col gap-3 rounded-lg border p-4">
      <p className="wrap-anywhere">
        <strong className="font-semibold">{invitationText(invitation)}</strong>{" "}
        <span className="text-muted-foreground">{expiryText(invitation)}</span>
      </p>
      <span className="flex flex-wrap gap-2">
        <Button
          type="button"
          className={PENDING_BUTTON}
          aria-disabled={busy || undefined}
          onClick={() => onAnswer(invitation, "accept")}
        >
          Accept
        </Button>
        <Button
          type="button"
          variant="ghost"
          className={PENDING_BUTTON}
          aria-disabled={busy || undefined}
          onClick={() => onAnswer(invitation, "decline")}
        >
          Decline
        </Button>
      </span>
      {error ? (
        <p role="alert" className="text-sm text-destructive wrap-anywhere">
          {error}
        </p>
      ) : null}
    </li>
  );
}

/**
 * The invitations open to the account, one row each: banners for someone who has an
 * Organization (on their Workspace, and on /invitations), or the first-sign-in rows for someone
 * new. The list owns the one refusal, said in the row it concerns, or above the list when that
 * row has gone (an invitation that was withdrawn meanwhile). Rows stay busy until the page read
 * again arrives.
 *
 * After an accept the reader goes to the account's Organization, carrying `suggested` (the
 * repository they asked to add). A decline that returns an Organization (someone new declining
 * the last one: api-service makes theirs) goes there too. Any other decline keeps the reader on
 * the page, which is read again with every query parameter it had; the list says what changed
 * and takes focus, since the row that had it is gone. When no invitation is left for someone
 * new, reading the page again lands them in their own Organization (the documented result of
 * having none left), after the refusal, if any, was said.
 */
export function InvitationList({
  invitations,
  variant,
  suggested = "",
}: {
  invitations: InvitationForYou[];
  variant: "banner" | "first";
  suggested?: string;
}) {
  const router = useRouter();
  const container = useRef<HTMLDivElement>(null);
  const [answering, setAnswering] = useState(false);
  const [refreshing, startTransition] = useTransition();
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const busy = answering || refreshing;

  function reload() {
    startTransition(() => router.refresh());
  }

  const answer: Answer = (invitation, kind) => {
    if (busy) return;
    void (async () => {
      setRefusal(null);
      setNotice(null);
      setAnswering(true);
      try {
        const moved = await (kind === "accept" ? accept(invitation.id) : decline(invitation.id));
        if (moved.organization && (kind === "accept" || variant === "first")) {
          router.replace(withSuggestion(workspacePath(), suggested));
          return;
        }
        if (kind === "decline") {
          setNotice(`You declined the invitation to ${invitation.organizationName}.`);
          container.current?.focus();
        }
        reload();
      } catch (caught) {
        setRefusal({
          id: invitation.id,
          text: failureMessage(
            caught,
            kind === "accept" ? "Accepting failed. Try again." : "Declining failed. Try again.",
          ),
        });
        if (caught instanceof ApiError && caught.code === "no_invitation") {
          // The row that had focus goes with the refreshed list.
          container.current?.focus();
          reload();
        } else if (caught instanceof ApiError && STALE_CODES.has(caught.code)) {
          reload();
        }
      }
      setAnswering(false);
    })();
  };

  const errorOf = (id: string) => (refusal?.id === id ? refusal.text : null);
  const placed = refusal !== null && invitations.some((invitation) => invitation.id === refusal.id);
  if (invitations.length === 0 && !notice && !refusal) return null;

  return (
    <div
      ref={container}
      tabIndex={-1}
      role="group"
      aria-label="Invitations"
      className="flex flex-col gap-3 outline-hidden"
    >
      {refusal && !placed ? (
        <p role="alert" className="text-sm text-destructive wrap-anywhere">
          {refusal.text}
        </p>
      ) : null}
      <p role="status" className="text-sm wrap-anywhere empty:sr-only">
        {notice}
      </p>
      {invitations.length > 0 ? (
        <ul className="flex flex-col gap-3">
          {invitations.map((invitation) =>
            variant === "banner" ? (
              <BannerRow
                key={invitation.id}
                invitation={invitation}
                suggested={suggested}
                busy={busy}
                error={errorOf(invitation.id)}
                onAnswer={answer}
              />
            ) : (
              <FirstRow
                key={invitation.id}
                invitation={invitation}
                busy={busy}
                error={errorOf(invitation.id)}
                onAnswer={answer}
              />
            ),
          )}
        </ul>
      ) : null}
    </div>
  );
}

/** What accepting does to the account's current Organization, in words, by the spec's cases. */
function OutcomeText({ outcome }: { outcome: InvitationReview["outcome"] }) {
  switch (outcome.kind) {
    case "join":
      return <p>You join it with this role.</p>;
    case "discard":
      return (
        <p>
          You leave {outcome.organization.name}, your Organization, which holds nothing yet: it is
          discarded.
        </p>
      );
    case "delete":
      return (
        <div className="flex flex-col gap-2">
          <p>
            You are the only member of {outcome.organization.name}. Accepting deletes it, for good,
            with:
          </p>
          <InventoryList inventory={outcome.inventory} />
          <p className="text-sm text-muted-foreground">
            Public wikis stay: they are everyone&apos;s.
          </p>
        </div>
      );
    case "leave":
      return (
        <p>
          You leave {outcome.organization.name}. Your chats there that you have not shared are
          deleted; everything else stays with its members.
        </p>
      );
    case "last_admin":
      return (
        <p>
          You are the last admin of {outcome.organization.name}, which has other members. Make one
          of them an admin first, in its{" "}
          <Link href={membersPath()} className="text-link underline underline-offset-4">
            Members
          </Link>{" "}
          settings, then come back.
        </p>
      );
  }
}

/**
 * The review page's answer: what accepting does, then Accept (with the Organization's name
 * typed when accepting deletes it). Accept is the destructive button when it deletes, and is
 * not offered to the last admin of an Organization with other members. A refusal that shows
 * what the page says has changed is kept while the page is read again; once the invitation is
 * gone, Accept is not offered at all and only the way back is.
 */
export function InvitationReviewForm({
  review,
  backHref,
  suggested = "",
}: {
  review: InvitationReview;
  backHref: string;
  suggested?: string;
}) {
  const id = useId();
  const router = useRouter();
  const [answering, setAnswering] = useState(false);
  const [refreshing, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [gone, setGone] = useState(false);
  const backLink = useRef<HTMLAnchorElement>(null);
  // Accept is replaced by the way back: focus follows to it.
  useEffect(() => {
    if (gone) backLink.current?.focus();
  }, [gone]);
  const { invitation, outcome } = review;
  const [typed, setTyped] = useState("");
  const blocked = outcome.kind === "last_admin";
  const confirmed = outcome.kind !== "delete" || confirmsName(typed, outcome.organization.name);
  const busy = answering || refreshing;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (blocked || !confirmed || busy) return;
    setError(null);
    setAnswering(true);
    try {
      const moved = await accept(
        invitation.id,
        outcome.kind === "delete" ? typed.trim() : undefined,
      );
      if (moved.organization) {
        router.replace(withSuggestion(workspacePath(), suggested));
        return;
      }
      startTransition(() => router.refresh());
    } catch (caught) {
      setError(failureMessage(caught, "Accepting failed. Try again."));
      if (caught instanceof ApiError && caught.code === "no_invitation") setGone(true);
      else if (caught instanceof ApiError && STALE_CODES.has(caught.code)) {
        startTransition(() => router.refresh());
      }
    }
    setAnswering(false);
  }

  return (
    <div className="flex flex-col gap-4 wrap-anywhere">
      <p className="text-lg">
        <strong className="font-semibold">{invitationText(invitation)}</strong>{" "}
        <span className="text-muted-foreground">{expiryText(invitation)}</span>
      </p>
      {gone ? null : <OutcomeText outcome={outcome} />}
      <form className="flex flex-col gap-3" noValidate onSubmit={(event) => void submit(event)}>
        {outcome.kind === "delete" && !gone ? (
          <div className="flex flex-col gap-2">
            <Label htmlFor={`${id}-confirm`} className="block leading-snug wrap-anywhere">
              Type {outcome.organization.name} to confirm
            </Label>
            <Input
              id={`${id}-confirm`}
              className="max-w-sm"
              value={typed}
              autoComplete="off"
              onChange={(event) => setTyped(event.target.value)}
            />
          </div>
        ) : null}
        <span className="flex flex-wrap gap-2">
          {gone ? null : outcome.kind === "delete" ? (
            <Button
              type="submit"
              variant="destructive"
              className={PENDING_BUTTON}
              aria-label={`Delete ${outcome.organization.name} and accept`}
              disabled={!confirmed}
              aria-disabled={busy || undefined}
            >
              <span aria-hidden>{"Delete "}</span>
              <span aria-hidden className="truncate">
                {outcome.organization.name}
              </span>
              <span aria-hidden>{" and accept"}</span>
            </Button>
          ) : (
            <Button
              type="submit"
              className={PENDING_BUTTON}
              disabled={blocked}
              aria-disabled={busy || undefined}
            >
              Accept
            </Button>
          )}
          <Button asChild variant={gone ? "outline" : "ghost"}>
            <Link ref={backLink} href={backHref}>
              {gone ? "Back" : "Not now"}
            </Link>
          </Button>
        </span>
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}
      </form>
    </div>
  );
}
