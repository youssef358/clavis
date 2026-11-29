# Security policy

## Reporting a vulnerability

Report it privately, through GitHub's private vulnerability reporting: on this repository's
**Security** tab, choose **Report a vulnerability**, or go straight to
<https://github.com/youssef358/clavis/security/advisories/new>. You can also contact
[@youssef358](https://github.com/youssef358) on GitHub. Please never open a public issue,
discussion or pull request for one.

Say what you found, how to reproduce it, and what an attacker could do with it. You will get an
answer within a week. Once a fix is out, the advisory is published, crediting you unless you
prefer otherwise.

Clavis is maintained by one person, so there is no bounty, but every report is read and taken
seriously.

## What is in scope

The code in this repository, run as documented:

- **Tenancy:** one Organization reading or changing another's data, its private wikis, chats,
  members or saved model key. Row-level security in Postgres is meant to make this impossible.
- **Authentication and sessions:** signing in as someone else, keeping a session after sign-out,
  cross-site request forgery against the API or the chat service.
- **The agents' tools:** a repository whose content makes `read_file`, `grep`, `glob` or
  `list_dir` read outside its own checkout (symlinks, path tricks, git configuration), or run
  anything.
- **Rendering:** a generated wiki page or chat answer that runs script in a reader's browser,
  loads a remote resource, or links somewhere unsafe.
- **Secrets:** a model key, a GitHub token or `MASTER_KEY` reaching a log, an API response, a
  container that does not need it, or a process's arguments.
- **Spending:** getting Clavis's own model key to spend past its daily limits.

## What is not in scope

- Denial of service by sheer volume.
- Weaknesses of the development setup itself: the compose file's development passwords and
  Temporal's dev server are for a developer's machine only.
- What a model writes: a wrong statement in a generated page or answer is a bug to report as an
  issue, not a vulnerability, unless it carries one of the problems above.
- Vulnerabilities in dependencies with no path to exploit them through Clavis; report those to
  the dependency.

## Supported versions

Only the latest commit of `main` is supported.
