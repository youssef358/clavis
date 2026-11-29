# Better Auth tables are not under row-level security

`user`, `session`, `account`, `verification`, `organization`, `member`, and
`invitation` have RLS neither enabled nor forced, unlike every org-scoped
domain table. Three reasons: Better Auth queries them through its own Drizzle
adapter on the ordinary `app_user` connection, outside `withOrgContext`, so any
policy keyed on `app.current_org_id` would break sign-in entirely; a user
legitimately spans organizations, so per-org row filtering is the wrong shape
for identity; and membership must be readable _before_ an org context can be
chosen, which is a bootstrapping problem RLS cannot solve.

Authorization for these tables is therefore enforced at the application layer
by the `orgContext` middleware, which resolves the session, verifies a `member`
row links that user to the `:orgId` in the path, and only then allows handlers
to open `withOrgContext`. This is the same app-layer posture already accepted
for the global `repos` table.

## Consequences

- A route that queries `member` or `organization` directly is not protected by
  the database. Such queries belong in the auth module or the middleware, never
  in feature code.
- The tenancy suite's catalog meta-guard keys on the column name `org_id`;
  Better Auth uses `organizationId`, so the guard does not fire on these
  tables. That is a coincidence of naming, not a designed exemption — if a
  future generated table gains a literal `org_id` column, the guard will
  correctly demand RLS, and the table must either get it or be added to an
  explicit, justified allowlist.
- Deleting an organization is not a cascade: the domain FKs added with Organizations are
  `ON DELETE RESTRICT`, so org deletion fails loudly and requires deliberate
  cleanup.
