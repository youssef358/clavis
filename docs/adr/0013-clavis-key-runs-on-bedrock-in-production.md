# Clavis's key runs on Amazon Bedrock in production

Clavis's key (the Platform Key) sends its model calls to Amazon Bedrock in production: Qwen3 235B
A22B 2507 (`qwen.qwen3-235b-a22b-2507-v1:0`), called in eu-north-1 with a long-term Bedrock API key
and paid by Clavis's AWS account. OpenRouter stays a supported provider for Clavis's key, and the
only one for an Organization's own key. Until now Bedrock was a development-only switch for local QA,
and production was to run on OpenRouter.

We chose this because the launch's money is on AWS: the AWS account holds promotional credit, the
OpenRouter account holds none, and the owner does not want to buy more. The model is also proven
there: every live check since chat existed ran on it. It runs inside eu-north-1, which the account
needs, since that account is pinned to one Region and cannot use cross-Region inference. The price
is real: on 2026-11-22 Bedrock listed the model at \$0.2266 in and \$0.9064 out per million tokens,
about three times OpenRouter's cheapest route (\$0.072 and \$0.44), and Bedrock does not cache it.
ADR 0011's dollar limits bound that spend.

## Consequences

- `PLATFORM_LLM_PROVIDER=bedrock` is a production setting. The start-up lines of the worker and the
  chat service, the comments, `.env.example` and the README stop calling it "dev only".
- Bedrock's errors get their own classification. They are read today by the rules written for
  OpenRouter's errors, so a throttled, refused or misconfigured Bedrock call can be reported as the
  wrong kind of failure.
- The prices that ADR 0011's limits use (`PLATFORM_LLM_INPUT_USD_PER_MTOK`,
  `PLATFORM_LLM_OUTPUT_USD_PER_MTOK`) are set to Bedrock's price for the model.
- An Organization without its own key sends its private code to Bedrock under Clavis's account
  (ADR 0011). The privacy policy says so.
- Revisions made on Bedrock carry `+bedrock:` in their Generator Version. Moving Clavis's key back
  to OpenRouter later regenerates each wiki on its next Refresh.
- The Bedrock API key is the emergency stop. Disabling it in the AWS console stops all spend on
  Clavis's key at once. Every Generation and answer on that key then fails as a system failure until
  a new key is set; Organizations on their own key and readers are not affected.
- When the credit runs out, the AWS card pays at list price. AWS promotional credit does not pay for
  everything: Route 53 domain registration, for one, is excluded.
- Reversing this means setting `PLATFORM_LLM_PROVIDER=openrouter` with a funded OpenRouter key and
  OpenRouter's prices for the model.
