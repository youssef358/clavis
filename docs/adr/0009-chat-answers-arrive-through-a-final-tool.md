# Chat answers arrive through a final tool

A chat answer's agent finishes by calling a tool, `answer` (`src/qa/answer-tool.ts`), whose input
is the answer's Markdown and the code ranges and wiki pages it rests on, instead of ending its last
step in plain text. Every step must call a tool (`toolChoice: "required"`), the last step the
budgets allow must call `answer` by name, and the loop ends on the first call to it, or on a step
that ended in error (a reading step cut at its output limit before any tool call is followed by
one step that must call `answer`, below). The chat service streams the call's `markdown` to the browser as the answer's
text while the model writes it, and checks the named sources against what the agent read before
they become the answer's `reliedOn`. We chose this because a model asked to answer in prose kept
ending with its own list of the sources it read, in a new form each time (a "Sources:" paragraph, a
`<Clavis>` block, `read_file`'s headers), above the list Clavis shows; the one prompt wording that
stopped it also stopped follow-up answers from reading code, and removing a list by matching its
text is guesswork. Structured output was not an option: in `ai` 7.0.137, `streamText`'s `output`
sends its response format on every step, tool steps included. A second call that writes the answer
would cost one more full-context call per answer and delay its first word.

## Consequences

- Only the answer goes over the wire: `start`, the `data-status` parts, the answer's one text part
  and the `finish` part. No tool event, no tool result (which held whole files) and no text the
  model writes before a tool call reaches the browser. The web-app's streaming code did not change.
- The answer streams only when the provider streams a tool call's input in pieces: Bedrock's
  Converse stream does, and a provider that sends the input whole shows the answer at once.
- A model chat uses must accept a forced tool choice, `"required"` and a named tool. The LLM
  Configuration's check tries both, so an Organization's model whose route cannot is refused when
  it is saved; the Platform model is checked by a live acceptance. A provider that ignores the
  choice leaves the answer `incomplete`, with nothing of the model's text shown.
- Chat never sends `toolChoice: "none"`, so the dev-only Bedrock middleware `toolHistoryAsText`
  passes chat's calls through; generation keeps its tools-off last step and the middleware. Under a
  named tool choice, `@ai-sdk/amazon-bedrock` sends that tool's definition alone, with the
  conversation's tool history kept.
- One `answer` call is final: what it streamed is the answer, and a second call never adds to it. A
  call whose input is broken ends the answer `incomplete`, with what was streamed kept. So does a
  step that ended in error (a step that broke its forced tool choice, or an upstream that failed):
  the loop stops after it instead of running on to the step budget.
- The answerer ends the model call itself in two cases, and the answer is then its call alone. Once
  the `answer` call has come back, whole or invalid, a call still running 2 seconds later is ended:
  the model is writing on toward its output limit, and nothing it writes can change the answer.
  The call is not cut at once, because the step's own finish, which carries its usage, comes a
  moment after the call. And an answer whose text has stopped growing for `CHAT_ANSWER_STALL_SECONDS`
  (30) while its call is still open ends `incomplete`, as a model caught in a loop inside the call
  would otherwise write on to the limit; the wait starts at the first text, so a provider that
  sends the input whole is never cut. A step cut this way reports no usage, so its tokens are not
  recorded.
- The step that must answer may write `CHAT_MAX_OUTPUT_TOKENS`; every other step may write
  `CHAT_MAX_READING_OUTPUT_TOKENS` (4,096 by default), since a read needs only a tool call. Which
  step answers is the model's choice, so an answer written before the last step gets the lower
  limit too, and a reading step cut at it while it writes the answer ends the answer `incomplete`.
- A reading step cut at that limit before it finished any tool call or wrote any of the answer
  does not end the answer: one more model call follows, a single step that must call `answer`,
  with `CHAT_MAX_OUTPUT_TOKENS` and the last step's instruction, on the conversation the cut step
  was given (what the cut step wrote is dropped). A model that writes thousands of tokens without
  a call has lost its way, while what it read before is still there to answer from. It happens
  once per answer and never after the step that already had to answer, so an answer makes no
  more model calls than `CHAT_MAX_STEPS`; if that step is cut too, the answer is `incomplete`.
  The cut step's tokens are paid and recorded. The log says how much the cut step wrote as text,
  as reasoning and into an unfinished tool call, and never what.
- The model's sources are checked, never trusted: a file range is cut to the lines `read_file`
  returned, an unread file or page is dropped, titles come from the wiki, and at most 30 entries are
  kept. Everything the agent read stays listed (`citations`, `wikiPages`).
- Writing Markdown inside a JSON string may lower a model's prose; the change is accepted only
  after a live comparison with answers written in plain text.
- Reversing this means ending the loop on a tools-off step again, streaming the model's text, and
  dropping `reliedOn`, which is optional in the shared schema, so stored answers still parse.
