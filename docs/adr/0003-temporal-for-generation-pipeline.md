# Temporal for the Generation pipeline

The Generation pipeline runs on Temporal (TypeScript SDK), despite pg-boss being the objectively lighter fit for a solo v1 — zero extra infrastructure, transactional with our Postgres data, mature enough. We chose Temporal with eyes open, for two reasons: true durable execution (a long multi-step pipeline that survives worker crashes and resumes mid-step, with per-activity retries, timeouts, and heartbeats instead of hand-chained jobs around a state row) and deliberate learning value — this is a portfolio-grade project and Temporal is the industry-standard durable-workflow engine.

## Consequences

- Dev runs `temporal server start-dev` in Docker Compose; prod means Temporal Cloud or self-hosting a node.
- Workflow code must follow Temporal's determinism rules; in-flight workflow versioning becomes a concern on deploys.
- If the ops cost ever outweighs the benefit, pipeline stages are already modeled as discrete activities, so a retreat to a queue-based design is a rewrite of orchestration glue, not of the activities themselves.
