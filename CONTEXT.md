# Clavis

Clavis (Latin: the key that unlocks a difficult text) is an organization-level product where teams add GitHub repositories to their workspace and an agentic system generates a browsable wiki (reports, architecture pages, diagrams), answers questions about the code, and emits llms.txt artifacts for coding agents.

## Language

### Tenancy

**Organization**:
The tenant. Owns members, LLM configuration, quotas, notifications, and chat history. Not a GitHub organization. An account belongs to exactly one: the first sign-in creates it, named after the GitHub username, with the account as its admin, unless an Invitation is waiting, which the account may accept instead. Members come only from Invitations, never from GitHub organization membership.
_Avoid_: team, tenant, account, workspace (for the tenant itself)

**Admin**:
A member who runs the Organization: invites and removes members, changes roles, renames or deletes the Organization, sets its LLM Configuration and installs the GitHub App for it. Every other member is a **member**, who adds and refreshes repositories, reads their wikis and asks in chats. An Organization always keeps at least one admin.
_Avoid_: owner (v1's third role, gone), manager

**Invitation**:
An admin's offer to one GitHub account, named by its GitHub username and matched by its GitHub id, to join the Organization as an admin or a member. It is seen only in Clavis, by that account once signed in (Clavis sends no message), and lasts seven days, or until its inviter leaves, is removed or stops being an admin. Accepting it moves the account: it leaves its Organization, which is discarded when it was its only member and held nothing, or deleted, after Clavis lists what goes and the account types its name, when it held something. The last admin of an Organization with other members makes another one admin before accepting.
_Avoid_: invite (as a noun), join request

**Workspace**:
An Organization's collection of added repositories. Exactly one per Organization in v1.
_Avoid_: dashboard, repo list

**GitHub organization**:
The GitHub-side entity the GitHub App is installed on. Always written fully qualified — never shortened to "org", which is reserved for Organization.

### Wiki production

**Generation**:
The background pipeline that reads a repository at a specific commit and produces a Wiki Revision. There is no index and no embeddings — the pipeline generates.
_Avoid_: indexing, ingestion, scanning

**Refresh**:
A Generation of a repository at its current default-branch HEAD, asked for by a member or started by a Scheduled refresh. When a published Wiki Revision already exists for that commit and the current Generator Version, nothing is regenerated: the Refresh is a free cache-hit Generation Run, and the member who asked is still notified. A Refresh that finds a Generation of the repository running waits for it: one fresh Generation Run starts once it ends, for every member who asked meanwhile, and each is notified.
_Avoid_: re-index, sync, update

**Scheduled refresh**:
A Refresh no member asked for, started by an hourly dispatcher when a repository is due and its default-branch HEAD has moved since the wiki it serves. A public repository's wiki is checked by the Platform every 7 days, the same for every Organization; its runs are the Platform's own and count against the scheduler's own public-wiki cap. A private repository's schedule is its Organization's: off until an admin sets an interval, from 1 hour to 90 days; its runs are Generation Runs like a member's, every member is told how each ends, and it pauses, telling every member once, when Clavis can no longer read the repository, it grows too large or its name now belongs to another repository. A head whose scheduled Generation failed is not tried again until it moves. A push never starts one.
_Avoid_: cron, sync, auto-update

**Generation Run**:
One attempt by an Organization to generate a repository at one commit, started by Adding a Repository to a Workspace, by a member's Refresh or by its private schedule: it either finds the Wiki Revision for that commit already published (a cache hit) or generates it. Generation Runs are what the per-Organization Generation quota counts, failed runs included and cache hits never; an attempt refused up front (lost access, no LLM Configuration, the quota reached) is not a Generation Run. The Platform's scheduled runs of public wikis belong to no Organization and are not Generation Runs.
_Avoid_: job, build

**Repository**:
A GitHub repository as known to the product — a single global record per GitHub repo, identified by its GitHub id. Adding a Repository to a Workspace links it; it never copies it. It keeps GitHub's description, language and stars as of its last add or Refresh, while GitHub says the repository is public.
_Avoid_: project, codebase

**Wiki Revision**:
The immutable output of one successful Generation: all wiki pages, diagrams, and llms.txt artifacts for a repository at one commit. Public repositories have global revisions shared by all Organizations, identified by (repository, commit, Generator Version). Private repositories have org-scoped revisions, identified by (Organization, repository, commit, Generator Version).
_Avoid_: wiki version, snapshot, index

**Generator Version**:
The pipeline's code version (its prompts and structure logic) combined with the model that generates: the Platform Key's model for a public repository, the Organization's LLM Configuration model for a private one. A change to either invalidates the revision cache for the revisions it affects, so the next Refresh of those repositories regenerates their wikis.

**Published Revision**:
The single Wiki Revision a repository currently serves. Publishing atomically moves this pointer; a failed Generation never moves it.
_Avoid_: live wiki, current wiki

**Quarantine**:
The state of a public Wiki Revision withheld from serving because its repository can no longer be read anonymously: it turned private, or it was deleted, which looks the same from outside. Nothing is deleted, and the revision is served again once the repository reads publicly again.
_Avoid_: delete, hide

**Wiki**:
The browsable documentation for a repository — the pages of its Published Revision, including the Overview and Architecture pages and their Mermaid diagrams. A public repository's Wiki is readable by anyone, signed in or not.
_Avoid_: report, docs, charts

**Public listing**:
The page anyone may browse, signed in or not, of every public Wiki an anonymous reader is served: each Repository with GitHub's description, language and stars, its page count and when its Published Revision was published, newest first, searched by name and description. A Repository appears once its public Wiki is published and leaves when it is quarantined. It never names an Organization.
_Avoid_: directory, catalogue, explore

**Citation**:
A source reference (file path and line range) recorded on a wiki page, or on a chat answer, for the code an agent actually read while writing it. Citations power deep links to GitHub and, later, incremental refresh.
_Avoid_: reference, source link

### Q&A

**Chat Session**:
An org-scoped conversation about one repository, pinned to the Wiki Revision that was published when the session started. A Refresh never changes a running session's ground truth. It is visible only to the member who started it, until they share it with the Organization (a Shared chat). Its answers carry Sources: the Citations of the code the agent read and the wiki pages it read. It closes, staying readable, if its revision is withdrawn from serving (Quarantine); a newer revision does not close it.
_Avoid_: conversation, thread

**Shared chat**:
A Chat Session its author shared with the Organization: every member reads it, read-only, and only its author asks in it, or stops sharing it. It stays the Organization's when its author leaves, shown as a former member's, and no one asks in it or stops sharing it any more (unless its author joins again). An admin reads a member's chat only once it is shared.
_Avoid_: public chat, team chat

### Model access

**LLM Configuration**:
An Organization's chosen provider, model, and encrypted API key (BYOK). Once saved, it pays for all Generation and Q&A on the Organization's private repositories, where only the counts of work apply; without one, those run on Clavis's key within its daily limits. Only the Organization's admins set or remove it, and it is checked with the provider before it is saved.
_Avoid_: API key settings, model settings

**Platform Key**:
The product's own model credentials, called **Clavis's key** wherever a member reads it. Pays for public-repository Generation and Q&A, and for an Organization's private repositories while it has no LLM Configuration, always within the daily spend limits. Each Wiki Revision and answer records which key paid (`key_source`).
_Avoid_: system key, default key

**Daily spend limit**:
A limit in dollars on what Clavis's key spends over a rolling 24 hours, priced from the token usage already stored on revisions and answers: the **public-wiki cap** ($5 a day of public-wiki Generations members started, for the whole Platform), the **scheduler's public-wiki cap** (another $5 a day, of the Platform's scheduled public-wiki Generations), the **private-wiki budget** ($5 a day of an Organization's private Generations on Clavis's key) and the **question budget** ($1 a day of an Organization's answers on Clavis's key, public or private). A limit refuses new work only; running work finishes.
_Avoid_: credits, balance (nothing carries over), rate limit

**Guardrail**:
A config-driven limit on Generation and Q&A: the repository size cap, the file-count cap, the per-Organization Generation quota (and its smaller count of public wikis), the per-Organization chat question quota, and the daily spend limits. Limits are configuration, the checks always exist.
_Avoid_: rate limit (that's transport-level), restriction
