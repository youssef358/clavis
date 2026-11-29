# Private-repo Wiki Revisions are org-scoped; public ones are shared

Public repositories get one global Wiki Revision per (repository, commit, Generator Version), shared by every Organization as a cache. Private repositories get org-scoped revisions — (Organization, repository, commit, Generator Version) — even when two Organizations both have legitimate GitHub access to the same private repo.

We chose this over the uniform "share whenever GitHub access is proven" model for two reasons: private wiki content (the most sensitive data in the system) carries an org_id and sits under Postgres RLS like every other tenant table, instead of relying on an app-level access check; and Generation cost attribution stays clean — an Organization's BYOK key only ever pays for its own revisions.

## Consequences

- The same private repo added by N Organizations is generated N times. Accepted.
- The revision model has two shapes (global vs org-scoped); access-control code must handle both, with the public path gated by an app-level visibility check rather than RLS.
- A repo flipping public→private stops being served from the shared revision immediately; each Organization needs its own Generation (with its own key) from then on.
