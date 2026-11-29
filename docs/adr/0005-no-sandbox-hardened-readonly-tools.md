# No execution sandbox in v1 — hardened read-only tools instead

Agents in this system (Generation and Q&A) have zero execution capability: their tools are read-only functions we implement ourselves (read_file, grep via ripgrep, list_dir) scoped to one checkout. With no arbitrary command execution, an execution sandbox (Daytona, E2B, Vercel Sandbox) would contain nothing — so v1 ships hardening instead of isolation infrastructure:

- clone with `core.symlinks=false` (symlinks materialize as inert text) and never `--recurse-submodules`;
- every tool canonicalizes paths and rejects resolution outside the checkout root (the cross-tenant symlink escape is the attack that matters — repo-cache checkouts of other repos sit on the same volume);
- ripgrep (never JS regex) with timeouts and output caps;
- wiki rendering sanitized: raw HTML disabled in markdown, Mermaid `securityLevel: 'strict'`, deep-link URLs built only from validated Citation paths;
- worker containers run non-root with resource limits.

Symlink/path-escape tests live in the suites of the code they guard, not in the tenancy test suite (amended once the pipeline existed): the path containment check (`apps/api-service/test/safe-path.test.ts`), the agent tools (`repo-tools.test.ts`), the repo cache (`repo-cache.test.ts`), the checkout inventory (`inventory.test.ts`) and publish validation (`validate-revision.test.ts`).

## Trigger for reversal

The moment any execute-capable agent feature is planned (running tests, build verification, a Bash tool), this decision flips: adopt per-job sandboxes — self-hosted Daytona preferred over its cloud, because uploading private repos to a third party undermines the org-trust story. The agent tool interface is the seam; sandbox-backed tools replace local-FS tools behind it without redesigning the pipeline.
