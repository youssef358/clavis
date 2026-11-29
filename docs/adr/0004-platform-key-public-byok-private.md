# Platform Key for public repos, BYOK for private repos

Amended by [ADR 0011](0011-clavis-key-for-private-repositories-within-limits.md): Clavis's key may also pay for an Organization's private repositories while it has no key of its own, within dollar limits.

Generation and Q&A on public repositories run on the product's own model credentials (Platform Key); private repositories always run on the owning Organization's LLM Configuration (BYOK). We accepted that public indexing is a platform-funded cost — a deliberate loss-leader that keeps public wiki quality consistent and lowers the barrier to trying the product — rather than generating shared public wikis with whichever org's key happened to ask first (inconsistent quality, awkward attribution) or scoping public wikis per org (defeats the shared cache).

The cost bomb is mitigated by config-driven Guardrails that exist from v1 (repository size cap, per-Organization Generation quota; cache hits are free) and by using a cheap-tier model for the public path (GLM/Kimi-class in dev; production tier decided at launch).

## Consequences

- BYOK means Organizations pay their own inference for private work — no billing infrastructure needed to avoid losing money per private Generation.
- An Organization cannot generate a private repo's wiki until it has configured an LLM Configuration; preflight fails fast with a user-fixable error.
- Platform spend scales with public-repo adoption and must be watched once strangers arrive; quotas are the throttle.
