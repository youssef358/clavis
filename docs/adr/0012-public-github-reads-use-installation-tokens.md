# Public GitHub reads use the GitHub App's installation tokens

Clavis reads three things from GitHub that are public: a repository's metadata when it is added,
the same again at each Refresh, and a GitHub account when an admin invites it by username. Until
now the member's own GitHub sign-in token read them. That token lives 8 hours and is renewed with
a refresh token that works once. When a copy of the database (a QA copy made with `CREATE DATABASE
… TEMPLATE clavis`) renewed the owner's sign-in first, `clavis` was left holding a refresh token
GitHub had already spent, and every add and Refresh answered "Sign out and sign in again".

We read public data with an installation token of Clavis's GitHub App instead, from the first
installation that gives one:

1. the **platform installation**, the App installed on Clavis's own GitHub account, named in
   `GITHUB_APP_PLATFORM_INSTALLATION_ID`;
2. the Organization's own installation, when it has one;
3. the member's sign-in token, only when neither gives a token. When GitHub refuses it, the API
   renews it once and reads once more; when the renewal is refused too, the web-app signs the
   member in with GitHub again and brings them back to the page.

An installation token is minted from the App's private key whenever one is needed, so there is no
refresh token to lose, and it has 5,000 requests an hour. GitHub's REST reference lists
installation access tokens for "Get a repository" and "Get a user", both usable "without
authentication ... if only public resources are requested", so an installation token reads any
public repository or account, granted or not
(<https://docs.github.com/en/rest/repos/repos#get-a-repository>,
<https://docs.github.com/en/rest/users/users#get-a-user>).

The platform installation comes first because it serves every Organization, most of which have
no installation (public repositories need none), and because it spends Clavis's rate limit, not an
Organization's. An Organization's own installation is the fallback where no platform one is set
(development, or a deployment that has not installed it) or GitHub mints it no token; it is used
only for that Organization's own requests, so no Organization's grant ever serves another.

Rejected: anonymous calls, which have 60 requests an hour per IP address, and production runs
behind one address; keeping the member's token first and only renewing on a refusal, which
leaves a dead sign-in in front of every add; and choosing among the App's installations
(`GET /app/installations`), which would read through another Organization's installation.

## Consequences

- A public read takes a public answer only. An installation token also reads the private
  repositories its installation was granted, the platform installation's included, so a private
  answer from the public read is ignored and a private repository still comes in only through the
  Organization's own installation. The platform installation should be granted public
  repositories only.
- The OAuth login App's token is no longer read for any of the three reads when the platform
  installation is set. It stays the sign-in, and the fallback.
- One rate limit, the platform installation's, is shared by every Organization's adds, Refreshes
  and invitations.
- An installation GitHub mints no token for (the App removed from that account, or suspended) is
  skipped with a warning in the API's log, and the next credential is tried.
- Nothing changes for visibility: preflight still decides it by anonymous `git ls-remote`, and
  clones still use the Organization's own installation for private repositories.
