"use client";

import {
  accountMoved,
  confirmsName,
  ORGANIZATION_NAME_MAX_LENGTH,
  organizationInput,
  type AccountOrganization,
  type OrgInventory,
} from "@clavis/shared";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { clientSend } from "@/lib/api/client";
import { ApiError, failureMessage, noLongerMember } from "@/lib/api/errors";
import { inventoryLines, leaveApiPath, membersPath, organizationApiPath } from "@/lib/members";
import { workspacePath } from "@/lib/workspace";

/** Why the reader cannot leave, or null when they can. */
export type LeaveBlock = "only_member" | "last_admin" | null;

/** Why the reader cannot leave, said to them; the last admin's names where to promote someone. */
function LeaveBlocked({ block }: { block: Exclude<LeaveBlock, null> }) {
  return (
    <p className="text-sm">
      {block === "only_member" ? (
        "You are its only member: delete it instead."
      ) : (
        <>
          You are its last admin: make another member an admin first, in{" "}
          <Link href={membersPath()} className="text-link underline underline-offset-4">
            Members
          </Link>
          .
        </>
      )}
    </p>
  );
}

/** Refusals that show the page no longer matches the server: it is read again. */
const STALE_CODES = new Set([
  "not_member",
  "forbidden_role",
  "last_admin",
  "only_member",
  "confirmation_required",
]);

/** The parts of the page a refusal can concern. */
type Part = "rename" | "leave" | "delete";

/** The one refusal on the page: which part it concerns, what it says, and whether it faults the value typed. */
type Refusal = { part: Part; text: string; invalid: boolean };

/** What a part reports when its call is refused or fails. */
type Report = {
  /** Clears the refusal when a part starts a new attempt. */
  clear: () => void;
  /** api-service's refusal, or a failure of the call, of `part`. */
  failed: (part: Part, caught: unknown, fallback: string) => void;
  /** The form's own check of what was typed. */
  refuse: (part: Part, text: string) => void;
};

/** A refusal, said next to the control it concerns, or above the page when that has gone. */
function RefusalText({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="text-sm break-words text-destructive">
      {children}
    </p>
  );
}

function Section({
  title,
  children,
  danger = false,
}: {
  title: string;
  children: ReactNode;
  danger?: boolean;
}) {
  const id = useId();
  return (
    <section
      aria-labelledby={id}
      className={
        danger
          ? "flex flex-col gap-3 rounded-lg border border-destructive/40 p-4"
          : "flex flex-col gap-3 rounded-lg border p-4"
      }
    >
      <h2 id={id} className="font-sans text-base font-semibold">
        {title}
      </h2>
      {children}
    </section>
  );
}

function Rename({
  organization,
  error,
  invalid,
  report,
}: {
  organization: AccountOrganization;
  error: string | null;
  invalid: boolean;
  report: Report;
}) {
  const router = useRouter();
  const id = useId();
  const field = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(organization.name);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    report.clear();
    setNotice(null);
    const input = organizationInput.safeParse({ name });
    if (!input.success) {
      report.refuse(
        "rename",
        input.error.issues.some((issue) => issue.code === "invalid_format")
          ? "A name cannot hold a control character, such as a tab."
          : `Enter a name of 1 to ${ORGANIZATION_NAME_MAX_LENGTH} characters.`,
      );
      field.current?.focus();
      return;
    }
    setPending(true);
    try {
      await clientSend("PATCH", organizationApiPath(organization.id), input.data);
      setName(input.data.name);
      setNotice("Saved.");
      router.refresh();
    } catch (caught) {
      report.failed("rename", caught, "Saving failed. Try again.");
    } finally {
      setPending(false);
    }
  }

  return (
    <form className="flex flex-col gap-2" noValidate onSubmit={(event) => void save(event)}>
      <Label htmlFor={`${id}-name`}>Name</Label>
      <div className="flex flex-wrap gap-2">
        <Input
          ref={field}
          id={`${id}-name`}
          className="min-w-0 max-w-sm flex-1"
          value={name}
          maxLength={ORGANIZATION_NAME_MAX_LENGTH}
          aria-invalid={invalid ? true : undefined}
          aria-describedby={error ? `${id}-error` : undefined}
          onChange={(event) => setName(event.target.value)}
        />
        <Button
          type="submit"
          variant="outline"
          className="aria-disabled:opacity-50"
          aria-disabled={pending || undefined}
        >
          Save
        </Button>
      </div>
      <p role="status" className="text-sm text-muted-foreground">
        {notice}
      </p>
      {error ? (
        <div id={`${id}-error`}>
          <RefusalText>{error}</RefusalText>
        </div>
      ) : null}
    </form>
  );
}

function Leave({
  organization,
  blocked,
  error,
  report,
}: {
  organization: AccountOrganization;
  blocked: LeaveBlock;
  error: string | null;
  report: Report;
}) {
  const router = useRouter();
  const leaveButton = useRef<HTMLButtonElement>(null);
  const confirmButton = useRef<HTMLButtonElement>(null);
  const focusMoves = useRef(false);
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);

  // Opening or closing the confirmation replaces the focused button: focus follows to its twin.
  useEffect(() => {
    if (!focusMoves.current) return;
    (confirming ? confirmButton : leaveButton).current?.focus();
  }, [confirming]);

  async function leave() {
    if (pending) return;
    report.clear();
    setPending(true);
    try {
      const moved = await clientSend(
        "POST",
        leaveApiPath(organization.id),
        undefined,
        accountMoved,
      );
      router.replace(moved.organization ? workspacePath() : "/");
    } catch (caught) {
      report.failed("leave", caught, "Leaving failed. Try again.");
      setPending(false);
    }
  }

  return (
    <Section title="Leave the Organization">
      <p className="text-sm text-muted-foreground">
        You get a new empty Organization of your own. Your chats here that you have not shared are
        deleted; the ones you shared stay, for its members to read.
      </p>
      {blocked ? (
        <LeaveBlocked block={blocked} />
      ) : confirming ? (
        <div className="flex min-w-0 max-w-full flex-wrap gap-2">
          <Button
            ref={confirmButton}
            type="button"
            variant="destructive"
            className="min-w-0 max-w-full aria-disabled:opacity-50"
            aria-label={`Leave ${organization.name}`}
            aria-disabled={pending || undefined}
            onClick={(event) => {
              // The second click of a double-click on the first button lands here.
              if (event.detail > 1) return;
              void leave();
            }}
          >
            <span aria-hidden>{"Leave "}</span>
            <span aria-hidden className="truncate">
              {organization.name}
            </span>
          </Button>
          <Button
            type="button"
            variant="ghost"
            onClick={() => {
              focusMoves.current = true;
              setConfirming(false);
            }}
          >
            Stay
          </Button>
        </div>
      ) : (
        <Button
          ref={leaveButton}
          type="button"
          variant="outline"
          className="min-w-0 max-w-full self-start"
          onClick={() => {
            focusMoves.current = true;
            setConfirming(true);
          }}
        >
          Leave the Organization
        </Button>
      )}
      {error ? <RefusalText>{error}</RefusalText> : null}
    </Section>
  );
}

/** What deleting deletes, one line each; nothing is listed of what it would not touch. */
export function InventoryList({ inventory }: { inventory: OrgInventory }) {
  return (
    <ul className="flex list-disc flex-col gap-1 pl-5 text-sm">
      {inventoryLines(inventory).map((line) => (
        <li key={line}>{line}</li>
      ))}
    </ul>
  );
}

function Delete({
  organization,
  inventory,
  error,
  report,
}: {
  organization: AccountOrganization;
  inventory: OrgInventory;
  error: string | null;
  report: Report;
}) {
  const router = useRouter();
  const id = useId();
  const [typed, setTyped] = useState("");
  const [pending, setPending] = useState(false);
  const matches = confirmsName(typed, organization.name);

  async function remove(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!matches || pending) return;
    report.clear();
    setPending(true);
    try {
      const moved = await clientSend(
        "DELETE",
        organizationApiPath(organization.id),
        { confirm: typed.trim() },
        accountMoved,
      );
      router.replace(moved.organization ? workspacePath() : "/");
    } catch (caught) {
      report.failed("delete", caught, "Deleting failed. Try again.");
      setPending(false);
    }
  }

  return (
    <Section title="Delete the Organization" danger>
      <p className="text-sm break-words">Deleting {organization.name} deletes, for good:</p>
      <InventoryList inventory={inventory} />
      <p className="text-sm text-muted-foreground">
        Its members each get a new empty Organization. Public wikis stay: they are everyone&apos;s.
        The GitHub App stays installed on GitHub; uninstall it there if you want.
      </p>
      <form className="flex flex-col gap-2" noValidate onSubmit={(event) => void remove(event)}>
        <Label htmlFor={`${id}-confirm`} className="block leading-snug wrap-anywhere">
          Type {organization.name} to confirm
        </Label>
        <div className="flex flex-wrap gap-2">
          <Input
            id={`${id}-confirm`}
            className="min-w-0 max-w-sm flex-1"
            value={typed}
            autoComplete="off"
            onChange={(event) => setTyped(event.target.value)}
          />
          <Button
            type="submit"
            variant="destructive"
            className="min-w-0 max-w-full aria-disabled:opacity-50"
            disabled={!matches}
            aria-disabled={pending || undefined}
          >
            Delete the Organization
          </Button>
        </div>
      </form>
      {error ? <RefusalText>{error}</RefusalText> : null}
    </Section>
  );
}

/**
 * Settings › Organization: its name, which an admin may change; leaving, for anyone the rules
 * let leave; and, for an admin, deleting it, after the list of what goes and its name typed.
 * A refusal is said in api-service's words next to the control it concerns, or above the page
 * when that control has gone; one that shows the page is stale also reads the page again.
 */
export function OrganizationSettings({
  organization,
  leave,
  inventory,
}: {
  organization: AccountOrganization;
  leave: LeaveBlock;
  /** What deleting would delete; null for a member, who cannot delete. */
  inventory: OrgInventory | null;
}) {
  const router = useRouter();
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const admin = organization.role === "admin";

  const report: Report = {
    clear: () => setRefusal(null),
    failed(part, caught, fallback) {
      // Removed, or the Organization deleted: the page is gone for the reader, who goes home.
      if (noLongerMember(caught)) {
        router.replace("/");
        return;
      }
      setRefusal({
        part,
        text: failureMessage(caught, fallback),
        invalid: caught instanceof ApiError && caught.code === "invalid_body",
      });
      if (caught instanceof ApiError && STALE_CODES.has(caught.code)) router.refresh();
    },
    refuse: (part, text) => setRefusal({ part, text, invalid: true }),
  };
  const errorOf = (part: Part) => (refusal?.part === part ? refusal.text : null);
  // Whether the part a refusal concerns is still on the page.
  const placed =
    refusal !== null &&
    (refusal.part === "leave" || (admin && (refusal.part === "rename" || inventory !== null)));

  return (
    <div className="flex flex-col gap-6">
      {refusal && !placed ? <RefusalText>{refusal.text}</RefusalText> : null}
      {admin ? (
        <Rename
          organization={organization}
          error={errorOf("rename")}
          invalid={refusal?.part === "rename" && refusal.invalid}
          report={report}
        />
      ) : (
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-6 text-sm">
          <dt className="text-muted-foreground">Name</dt>
          <dd className="break-words">{organization.name}</dd>
        </dl>
      )}
      <Leave organization={organization} blocked={leave} error={errorOf("leave")} report={report} />
      {inventory ? (
        <Delete
          organization={organization}
          inventory={inventory}
          error={errorOf("delete")}
          report={report}
        />
      ) : null}
    </div>
  );
}
