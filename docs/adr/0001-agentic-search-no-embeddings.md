# Agentic search over git checkouts, no embeddings

A repo-documentation product with Q&A looks like a textbook embedding-RAG system, and we deliberately built it without one. Both Generation and Q&A operate on cached git checkouts through agent tools (grep/read/glob), with wiki structure planned by the model over a file inventory. The 2026 evidence drove this: Anthropic removed vector search from Claude Code after grep-based agentic search outperformed it, an Amazon Science paper (AAAI 2026) measured agentic keyword search at ~94.5% of RAG faithfulness with zero vector store, and both Vercel OpenWiki and the CodeWiki paper (arXiv 2510.24428) ship without embeddings.

## Consequences

- Refresh is cheap: no re-embedding on every push — the main recurring-cost lever of embedding systems disappears.
- No pgvector, no chunking pipeline, no embedding-model dependency in v1.
- Q&A requires a checkout to be available (or re-clonable) at question time; the repo cache is therefore load-bearing, not an optimization.
- If org-wide cross-repo semantic search is ever built, embeddings come back for that feature only (pgvector + a code-specialized embedding model), without changing this decision for per-repo Generation and Q&A.
