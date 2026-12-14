# The dispatcher reads due schedules across Organizations

The scheduled refresh has one dispatcher for the whole Platform: an hourly tick that takes the
schedules now due, most overdue first, and starts their Generations two at a time. Public wikis
are easy: their due times live on `repos`, which has no row-level security. A private schedule
lives on its Organization's Workspace entry, in `workspace_repos`, which RLS shows to that
Organization only. To pick the most overdue schedules of every Organization, the dispatcher has
to read across them before it knows which Organization's context to enter.

We added one SQL function, `due_private_refreshes(p_now, p_limit)`. It is `SECURITY DEFINER`
with `row_security = off`, its `search_path` is fixed, and only `app_user` may execute it. It
returns four columns of the active, unpaused schedules that are due: the Organization's id, the
repository's id, the due time and the interval, ordered by how overdue each is relative to its
interval, at most `p_limit` rows. It never returns a repository's name, an Organization's name,
a wiki, a key or anything a member wrote. Everything the dispatcher does next, the head lookup,
the checks, the pause, the Generation, runs in that Organization's own context, as a member's
Refresh does.

We chose this over two alternatives:

- **A table outside RLS** holding every private schedule, like `repos`. The schedule belongs to
  the Workspace entry: it is set, paused and removed with it. A second table would have to be
  kept in step with every add, removal, pause and Organization deletion, and it would show every
  Organization's schedules to any code that reads it.
- **A platform-context policy** on `workspace_repos`, letting the platform context
  (`withOrgContext(db, null)`) read every entry. That widens every query that runs in the
  platform context, today and later, to every Organization's Workspace, columns included. The
  function widens one fixed query to four columns.

## Consequences

- The function is the one read of `workspace_repos` that crosses Organizations. A change to it
  is a change to what crosses: it must keep returning ids and times only, and the tenancy tests
  pin what it returns and who may call it.
- A paused or broken entry is never returned, so a schedule that lost access stops costing a
  lookup every hour until an admin resumes it.
- The dispatcher still enters each Organization's context for every write, so RLS keeps
  checking each one.
