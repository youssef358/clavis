/**
 * A stand-in `fetch` for the real OpenRouter adapter: it answers the way OpenRouter's
 * chat completions endpoint does (https://openrouter.ai/docs/api-reference/errors —
 * errors are `{ error: { code, message, metadata? } }`), and records each request so a
 * test can assert what the adapter sent. When a test fails, fix the code, never this
 * stand-in — unless it misrepresents OpenRouter itself.
 */
export interface RecordedRequest {
  url: string;
  headers: Headers;
  body: Record<string, unknown>;
}

export interface OpenRouterAnswer {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}

export function openRouterFetch(
  answer: OpenRouterAnswer | ((request: RecordedRequest) => OpenRouterAnswer),
): { fetch: typeof globalThis.fetch; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  const standIn = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    // Like the real fetch: an aborted signal rejects with its reason, untouched.
    if (init?.signal?.aborted) {
      const reason: unknown = init.signal.reason;
      return Promise.reject(
        reason instanceof Error
          ? reason
          : new DOMException("This operation was aborted", "AbortError"),
      );
    }
    const request: RecordedRequest = {
      url: input instanceof Request ? input.url : input.toString(),
      headers: new Headers(init?.headers),
      body:
        typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {},
    };
    requests.push(request);
    const { status, body, headers } = typeof answer === "function" ? answer(request) : answer;
    return Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json", ...headers },
      }),
    );
  };
  return { fetch: standIn, requests };
}

/** A successful, non-streaming OpenRouter chat completion. */
export function chatCompletion(text: string, model = "z-ai/glm-5.3-flash"): unknown {
  return {
    id: "gen-1760000000-abc",
    object: "chat.completion",
    created: 1_760_000_000,
    model,
    provider: "Z.AI",
    choices: [
      {
        index: 0,
        logprobs: null,
        finish_reason: "stop",
        native_finish_reason: "stop",
        message: { role: "assistant", content: text, refusal: null, reasoning: null },
      },
    ],
    usage: {
      prompt_tokens: 120,
      completion_tokens: 30,
      total_tokens: 150,
      prompt_tokens_details: { cached_tokens: 100 },
      completion_tokens_details: { reasoning_tokens: 10 },
    },
  };
}

/** A successful, non-streaming OpenRouter chat completion that calls one tool. */
export function toolCallCompletion(
  toolName: string,
  input: unknown,
  model = "z-ai/glm-5.3-flash",
): unknown {
  return {
    id: "gen-1760000000-ghi",
    object: "chat.completion",
    created: 1_760_000_000,
    model,
    provider: "Z.AI",
    choices: [
      {
        index: 0,
        logprobs: null,
        finish_reason: "tool_calls",
        native_finish_reason: "tool_calls",
        message: {
          role: "assistant",
          content: null,
          refusal: null,
          reasoning: null,
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: toolName, arguments: JSON.stringify(input) },
            },
          ],
        },
      },
    ],
    usage: { prompt_tokens: 120, completion_tokens: 12, total_tokens: 132 },
  };
}

/**
 * A non-streaming completion an upstream broke off mid-answer, as OpenRouter documents
 * it: HTTP 200, whatever text was written, `finish_reason: "error"`, and the error on
 * the choice itself rather than as a top-level `error` body.
 */
export function interruptedCompletion(partialText: string, model = "z-ai/glm-5.3-flash"): unknown {
  return {
    id: "gen-1760000000-def",
    object: "chat.completion",
    created: 1_760_000_000,
    model,
    provider: "Z.AI",
    choices: [
      {
        index: 0,
        finish_reason: "error",
        message: { role: "assistant", content: partialText },
        error: {
          code: 502,
          message: "Provider disconnected mid-stream",
          metadata: { error_type: "provider_unavailable" },
        },
      },
    ],
  };
}

/** An OpenRouter error body. */
export function openRouterErrorBody(
  code: number,
  message: string,
  metadata?: Record<string, unknown>,
): unknown {
  return { error: { code, message, ...(metadata ? { metadata } : {}) } };
}
