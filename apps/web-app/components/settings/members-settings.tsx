"use client";

import {
  GITHUB_LOGIN_MAX_LENGTH,
  INVITATION_DAYS,
  invitationInput,
  type MemberList,
  type OrgMember,
  type OrgRole,
  type PendingInvitation,
} from "@clavis/shared";
import { ChevronDownIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  InputGroupText,
} from "@/components/ui/input-group";
import { Label } from "@/components/ui/label";
import { clientSend } from "@/lib/api/client";
import { ApiError, failureMessage, noLongerMember } from "@/lib/api/errors";
import {
  initialsOf,
  invitationApiPath,
  invitationsApiPath,
  memberApiPath,
  ROLE_NAMES,
} from "@/lib/members";
import { formatUtcDay } from "@/lib/utc-time";
import { cn } from "@/lib/utils";

/** A native select drawn as the app's inputs are. */
const SELECT =
  "h-8 rounded-lg border border-input bg-transparent px-2.5 text-sm outline-hidden transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:opacity-50 aria-invalid:border-destructive dark:bg-input/30";

/** Refusals that show the page no longer matches the server: the list is read again. */
const STALE_CODES = new Set(["not_member", "no_invitation", "forbidden_role"]);

/** Refusals of an invitation that are about the username typed, not about GitHub or the session. */
const USERNAME_CODES = new Set([
  "unknown_github_user",
  "not_a_person",
  "already_member",
  "invalid_body",
]);

/** What a row or the form reports when a change succeeds or is refused. */
type Report = {
  changed: (notice: string, options?: { focusList?: boolean }) => void;
  /** api-service's refusal, or a failure of the call, of the row or form `key`. */
  failed: (key: string, caught: unknown, fallback: string) => void;
  /** The form's own check of what was typed: `text` is the sentence to show. */
  refuse: (key: string, text: string) => void;
};

/**
 * The one refusal on the page: which row or form it concerns, what it says, and whether it is
 * about the username typed in the invite form.
 */
type Refusal = { key: string; text: string; username: boolean };

/** The two-letter tile that stands where an avatar would. */
function Initials({ name, dashed = false }: { name: string; dashed?: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "flex size-9 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-semibold text-muted-foreground",
        dashed && "border border-dashed border-input bg-transparent",
      )}
    >
      {initialsOf(name)}
    </span>
  );
}

/** A refusal, said in the row or form it concerns, or above the list when that has gone. */
function RefusalText({ id, children }: { id?: string; children: ReactNode }) {
  return (
    <p id={id} role="alert" className="basis-full text-sm text-destructive">
      {children}
    </p>
  );
}

/** The invite form: a GitHub username and a role. */
function InviteForm({
  orgId,
  error,
  invalid,
  report,
}: {
  orgId: string;
  error: string | null;
  invalid: boolean;
  report: Report;
}) {
  const id = useId();
  const field = useRef<HTMLInputElement>(null);
  const [login, setLogin] = useState("");
  const [role, setRole] = useState<OrgRole>("member");
  const [pending, setPending] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    // A second submit while the first is under way (Enter again, or a double-click) sends nothing.
    if (pending) return;
    const input = invitationInput.safeParse({
      githubLogin: login.trim().replace(/^@/, ""),
      role,
    });
    if (!input.success) {
      report.refuse("invite", "Enter a GitHub username: letters, digits and single hyphens.");
      field.current?.focus();
      return;
    }
    setPending(true);
    try {
      await clientSend("POST", invitationsApiPath(orgId), input.data);
      setLogin("");
      report.changed(`Invited @${input.data.githubLogin}.`);
    } catch (caught) {
      report.failed("invite", caught, "Inviting failed. Try again.");
    } finally {
      setPending(false);
    }
  }

  return (
    <section aria-labelledby={`${id}-title`} className="flex flex-col gap-3 rounded-lg border p-4">
      <h2 id={`${id}-title`} className="font-sans text-base font-semibold">
        Invite someone
      </h2>
      <form
        className="flex flex-col gap-2 sm:flex-row sm:items-end"
        noValidate
        onSubmit={(event) => void submit(event)}
      >
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <Label htmlFor={`${id}-login`}>GitHub username</Label>
          <InputGroup>
            <InputGroupAddon>
              <InputGroupText>@</InputGroupText>
            </InputGroupAddon>
            <InputGroupInput
              ref={field}
              id={`${id}-login`}
              value={login}
              onChange={(event) => setLogin(event.target.value)}
              maxLength={GITHUB_LOGIN_MAX_LENGTH + 1}
              autoComplete="off"
              spellCheck={false}
              aria-invalid={invalid ? true : undefined}
              aria-describedby={error ? `${id}-help ${id}-error` : `${id}-help`}
            />
          </InputGroup>
        </div>
        <div className="flex items-end gap-2">
          <div className="flex flex-col gap-2">
            <Label htmlFor={`${id}-role`}>Role</Label>
            <select
              id={`${id}-role`}
              className={SELECT}
              value={role}
              onChange={(event) => setRole(event.target.value === "admin" ? "admin" : "member")}
            >
              <option value="member">{ROLE_NAMES.member}</option>
              <option value="admin">{ROLE_NAMES.admin}</option>
            </select>
          </div>
          <Button
            type="submit"
            className="aria-disabled:opacity-50"
            aria-disabled={pending || undefined}
          >
            Invite
          </Button>
        </div>
      </form>
      <p id={`${id}-help`} className="text-sm text-muted-foreground">
        They see the invitation when they sign in to Clavis; tell them yourself, Clavis sends no
        message. It expires after {INVITATION_DAYS} days.
      </p>
      {error ? <RefusalText id={`${id}-error`}>{error}</RefusalText> : null}
    </section>
  );
}

/**
 * A member's role as a menu that writes only when an item is chosen: moving through the items
 * with the keyboard changes nothing. The trigger keeps focus and shows the chosen role while the
 * change is in flight.
 */
function RoleMenu({
  name,
  role,
  pending,
  onChoose,
}: {
  name: string;
  role: OrgRole;
  pending: boolean;
  onChoose: (role: OrgRole) => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-label={`Role of ${name}: ${ROLE_NAMES[role]}`}
          aria-disabled={pending || undefined}
          className="min-w-0 max-w-full aria-disabled:opacity-50"
        >
          {ROLE_NAMES[role]}
          <ChevronDownIcon aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuRadioGroup
          value={role}
          onValueChange={(value) => {
            if (!pending && value !== role && (value === "admin" || value === "member")) {
              onChoose(value);
            }
          }}
        >
          <DropdownMenuRadioItem value="admin">{ROLE_NAMES.admin}</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="member">{ROLE_NAMES.member}</DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function MemberRow({
  orgId,
  member,
  canManage,
  error,
  report,
}: {
  orgId: string;
  member: OrgMember;
  canManage: boolean;
  error: string | null;
  report: Report;
}) {
  const nameId = useId();
  const removeButton = useRef<HTMLButtonElement>(null);
  const confirmButton = useRef<HTMLButtonElement>(null);
  const focusMoves = useRef(false);
  const [pending, setPending] = useState(false);
  const [confirming, setConfirming] = useState(false);
  // The role just chosen, shown until the page is read again with the member's new role.
  const [chosen, setChosen] = useState<{ from: OrgRole; to: OrgRole } | null>(null);
  const [seenRole, setSeenRole] = useState(member.role);
  if (seenRole !== member.role) {
    // The server's role changed: what was chosen here no longer stands.
    setSeenRole(member.role);
    setChosen(null);
  }
  const shownRole = chosen && chosen.from === member.role ? chosen.to : member.role;
  const managed = canManage && !member.you;
  const key = `member:${member.userId}`;

  // Opening or closing the confirmation replaces the focused button: focus follows to its twin.
  useEffect(() => {
    if (!focusMoves.current) return;
    (confirming ? confirmButton : removeButton).current?.focus();
  }, [confirming]);

  async function change(role: OrgRole) {
    setPending(true);
    setChosen({ from: member.role, to: role });
    try {
      await clientSend("PATCH", memberApiPath(orgId, member.userId), { role });
      report.changed(`${member.name} is now ${role === "admin" ? "an admin" : "a member"}.`);
    } catch (caught) {
      setChosen(null);
      report.failed(key, caught, "Changing the role failed. Try again.");
    } finally {
      setPending(false);
    }
  }

  async function remove() {
    if (pending) return;
    setPending(true);
    try {
      await clientSend("DELETE", memberApiPath(orgId, member.userId));
      report.changed(`${member.name} was removed.`, { focusList: true });
    } catch (caught) {
      report.failed(key, caught, "Removing failed. Try again.");
      setPending(false);
    }
  }

  return (
    <li className="flex flex-wrap items-center gap-3 py-3">
      <Initials name={member.name} />
      <span className="flex min-w-0 flex-1 flex-col">
        <span id={nameId} className="truncate font-medium">
          {member.name}
        </span>
        <span className="truncate text-sm text-muted-foreground">
          {member.githubLogin ? `@${member.githubLogin}` : null}
          {member.githubLogin && member.you ? (
            <>
              {" "}
              <span aria-hidden>·</span>{" "}
            </>
          ) : null}
          {member.you ? "you" : null}
        </span>
      </span>
      {managed ? (
        <span className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
          <RoleMenu
            name={member.name}
            role={shownRole}
            pending={pending}
            onChoose={(r) => void change(r)}
          />
          {confirming ? (
            <>
              <Button
                ref={confirmButton}
                type="button"
                variant="destructive"
                size="sm"
                className="min-w-0 max-w-full aria-disabled:opacity-50"
                aria-label={`Remove ${member.name}`}
                aria-disabled={pending || undefined}
                onClick={(event) => {
                  // The second click of a double-click on Remove lands here.
                  if (event.detail > 1) return;
                  void remove();
                }}
              >
                <span aria-hidden>{"Remove "}</span>
                <span aria-hidden className="truncate">
                  {member.name}
                </span>
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  focusMoves.current = true;
                  setConfirming(false);
                }}
              >
                Keep
              </Button>
            </>
          ) : (
            <Button
              ref={removeButton}
              type="button"
              variant="ghost"
              size="sm"
              aria-describedby={nameId}
              onClick={() => {
                focusMoves.current = true;
                setConfirming(true);
              }}
            >
              Remove
            </Button>
          )}
        </span>
      ) : (
        <span className="text-sm">{ROLE_NAMES[member.role]}</span>
      )}
      {error ? <RefusalText>{error}</RefusalText> : null}
    </li>
  );
}

function InvitationRow({
  orgId,
  invitation,
  error,
  report,
}: {
  orgId: string;
  invitation: PendingInvitation;
  error: string | null;
  report: Report;
}) {
  const [pending, setPending] = useState(false);

  async function cancel() {
    if (pending) return;
    setPending(true);
    try {
      await clientSend("DELETE", invitationApiPath(orgId, invitation.id));
      report.changed(`The invitation of @${invitation.githubLogin} was cancelled.`, {
        focusList: true,
      });
    } catch (caught) {
      report.failed(`invitation:${invitation.id}`, caught, "Cancelling failed. Try again.");
      setPending(false);
    }
  }

  return (
    <li className="flex flex-wrap items-center gap-3 py-3">
      <Initials name={invitation.githubLogin} dashed />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate font-medium">@{invitation.githubLogin}</span>
        <span className="text-sm text-muted-foreground">
          Invited by {invitation.inviterName} on {formatUtcDay(invitation.createdAt)}{" "}
          <span aria-hidden>·</span> expires {formatUtcDay(invitation.expiresAt)}
        </span>
      </span>
      <span className="flex items-center gap-2">
        <span className="text-sm">{ROLE_NAMES[invitation.role]}</span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="aria-disabled:opacity-50"
          aria-disabled={pending || undefined}
          aria-label={`Cancel the invitation of @${invitation.githubLogin}`}
          onClick={() => void cancel()}
        >
          Cancel
        </Button>
      </span>
      {error ? <RefusalText>{error}</RefusalText> : null}
    </li>
  );
}

/**
 * Settings › Members: the members, and for an admin (`canManage`, decided by api-service) the
 * invite form, a role menu and Remove on each other member, and the pending invitations. Each
 * change reads the page again from api-service, which owns every rule (the last admin, who may
 * do what). A refusal is said in api-service's words, in the row or form it concerns, or above
 * the list when the page read again no longer has that row or form; one that shows the page is
 * stale also reads the page again.
 */
export function MembersSettings({ orgId, list }: { orgId: string; list: MemberList }) {
  const router = useRouter();
  const id = useId();
  const listTitle = useRef<HTMLHeadingElement>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<Refusal | null>(null);

  const report: Report = {
    changed(text, options) {
      setRefusal(null);
      setNotice(text);
      if (options?.focusList) listTitle.current?.focus();
      router.refresh();
    },
    failed(key, caught, fallback) {
      // Removed, or the Organization deleted: the page is gone for the reader, who goes home.
      if (noLongerMember(caught)) {
        router.replace("/");
        return;
      }
      setNotice(null);
      setRefusal({
        key,
        text: failureMessage(caught, fallback),
        username: caught instanceof ApiError && USERNAME_CODES.has(caught.code),
      });
      if (caught instanceof ApiError && STALE_CODES.has(caught.code)) router.refresh();
    },
    refuse(key, text) {
      setNotice(null);
      setRefusal({ key, text, username: true });
    },
  };
  const errorOf = (key: string) => (refusal?.key === key ? refusal.text : null);
  // Whether the row or form a refusal concerns is still on the page.
  const placed =
    refusal !== null &&
    (refusal.key === "invite"
      ? list.canManage
      : refusal.key.startsWith("invitation:")
        ? (list.invitations ?? []).some((i) => `invitation:${i.id}` === refusal.key)
        : list.members.some((m) => `member:${m.userId}` === refusal.key));

  return (
    <div className="flex flex-col gap-8">
      {list.canManage ? (
        <InviteForm
          orgId={orgId}
          error={errorOf("invite")}
          invalid={refusal?.key === "invite" && refusal.username}
          report={report}
        />
      ) : null}
      {refusal && !placed ? <RefusalText>{refusal.text}</RefusalText> : null}
      <p role="status" className={cn("text-sm", !notice && "sr-only")}>
        {notice}
      </p>
      <section aria-labelledby={`${id}-members`} className="flex flex-col gap-1">
        <h2
          ref={listTitle}
          id={`${id}-members`}
          tabIndex={-1}
          className="font-sans text-base font-semibold outline-hidden"
        >
          Members ({list.members.length})
        </h2>
        <ul className="divide-y">
          {list.members.map((member) => (
            <MemberRow
              key={member.userId}
              orgId={orgId}
              member={member}
              canManage={list.canManage}
              error={errorOf(`member:${member.userId}`)}
              report={report}
            />
          ))}
        </ul>
      </section>
      {list.invitations && list.invitations.length > 0 ? (
        <section aria-labelledby={`${id}-invitations`} className="flex flex-col gap-1">
          <h2 id={`${id}-invitations`} className="font-sans text-base font-semibold">
            Pending invitations
          </h2>
          <ul className="divide-y">
            {list.invitations.map((invitation) => (
              <InvitationRow
                key={invitation.id}
                orgId={orgId}
                invitation={invitation}
                error={errorOf(`invitation:${invitation.id}`)}
                report={report}
              />
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
