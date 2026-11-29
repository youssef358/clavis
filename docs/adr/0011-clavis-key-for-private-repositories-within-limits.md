# Clavis's key for private repositories, within dollar limits

Clavis's own model credentials (the Platform Key, "Clavis's key" in the product) pay for every
public repository and, for an Organization that has not saved its own OpenRouter key, for its
private repositories too. Saving its own key decides: from then on its private repositories run on
its key. Public repositories always run on Clavis's key, since one public wiki serves everyone.

Where Clavis pays, it limits in dollars, each over a rolling 24 hours, from the token usage it
already stores, priced at configured dollars per million tokens:

- public wikis: \$5 a day for the whole Platform, and at most 3 per Organization a day;
- private wikis on Clavis's key: \$5 a day per Organization;
- questions on Clavis's key, about public or private repositories: \$1 a day per Organization.

Where the Organization pays, only the counts of work stay: 100 Generations and 200 questions a
day. Each revision and answer records who paid (`key_source`), so the sums read the right rows.

We chose this over ADR 0004's rule that private repositories always need the Organization's own
key. That rule made a private repository the one thing a new Organization could not try without
first buying OpenRouter credit, and its only bound on Clavis's spend was a count of Generations,
which cannot bound money when one Generation of the same repository costs from \$0.11 to \$0.88.
Prompt caching was rejected as the way to lower that spend: the Platform model on Bedrock (Qwen3
235B) does not cache at all. Capping each run's tokens was rejected too: an answer or a page cut
short to save tokens is worse than one refused before it starts.

## Consequences

- An Organization without its own key sends its private repositories' code to Clavis's model
  provider (Amazon Bedrock under Clavis's account, which does not train on prompts). The web-app
  says so where a repository is added and in Settings, and the privacy policy must.
- `llm_config_missing` no longer stops a private repository: preflight and chat fall back to
  Clavis's key. A Generation already running on the Organization's own key still fails with it if
  the key is removed mid-run.
- A Generation keeps the key preflight chose until it ends, even if the Organization saves or
  removes its key meanwhile: running work finishes. Chat chooses for each answer.
- The worst case for Clavis's bill is \$5 a day plus \$6 a day per active Organization. A limit
  refuses new work only, so running work and two starts at the same moment can pass it; the limits
  are a throttle, like the counts before them.
- A private revision on Clavis's key carries the Platform's Generator Version (its provider and
  model), so saving a key and refreshing regenerates it on the Organization's model.
- Billing remains out of scope: an Organization never pays Clavis, and a limit's message points to
  its own key as the way past it.
