# One Organization per account

Every account belongs to exactly one Organization. Signing up creates it, with the account as its
admin; someone invited joins the inviter's Organization instead, and leaving one gives the account a
new empty Organization of its own. The database enforces "at most one" with a unique index on
`member.user_id`, and the sign-in, invitation, leaving and removal flows enforce "at least one". An
Organization has two roles, admin and member. Invitations name a GitHub account, matched by its
GitHub id.

We chose this over v1's model, where an account could create and join any number of Organizations,
because nobody needs several: a person working alone is an Organization of one, and a team is one
shared Organization. That is how Devin's Free, Pro, Max and Teams plans work; only its Enterprise
plan, for large companies, puts one person in several Organizations. Several memberships cost an
Organization switcher, a "create an organization" step and an `orgId` choice on every screen, for no
use. Personal accounts beside team Organizations (GitHub's model) were rejected because every
org-scoped table would need two kinds of owner, which would change the RLS policies and every query.

## Consequences

- Tenancy in the database does not change: every org-scoped row still carries `org_id` under RLS
  through `withOrgContext`, and public wikis stay shared with `org_id NULL`.
- ADR 0006 gave three reasons for keeping Better Auth's tables out of RLS. One, that "a user
  legitimately spans organizations", no longer holds. The other two still do: Better Auth queries
  its tables outside `withOrgContext`, and membership must be read before an Organization context
  exists. So the auth tables stay RLS-free, and authorization for them stays in the `orgContext`
  middleware.
- Accepting an invitation, leaving and removal each replace a membership in one transaction, so an
  account is never left without an Organization.
- An Organization can now be deleted, by an admin, after a list of what goes: an invited person
  who is the only member of an Organization with content deletes it to join another. The domain's
  `ON DELETE RESTRICT` foreign keys stay; deletion clears each org-scoped table deliberately.
- An existing database where an account belongs to several Organizations must be reduced to one
  each, by a script in which the operator names the one to keep, before the unique index applies.
- A future Enterprise layer, several Organizations under one company, would reopen this decision.
