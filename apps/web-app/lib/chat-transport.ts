import "client-only";
import type { ChatQuestion } from "@clavis/shared";
import { DefaultChatTransport, generateId, type UIMessageChunk } from "ai";
import { readApiError, unreachableApiError } from "@/lib/api/errors";
import { apiPath } from "@/lib/api/request";
import { chatMessagesApiPath, messageText, type ClavisChatMessage } from "@/lib/chat";

/**
 * fetch for a question. A refusal (any answer but a 2xx) becomes the ApiError its JSON body
 * names, as the client's other calls do, instead of the AI SDK's error, whose message is the
 * raw body. No answer at all is `api_unreachable`, except an abort (the member stopped, or left
 * the page), which keeps its own error so that useChat reads it as a stop.
 */
async function questionFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(input, init);
  } catch (cause) {
    if (init?.signal?.aborted) throw cause;
    throw unreachableApiError(cause);
  }
  if (!response.ok) throw await readApiError(response);
  return response;
}

/**
 * The AI SDK's transport, which gives the answer's message an id on the stream's `start` chunk
 * when the chat service sent none (it never does): useChat adds a message to the chat on a
 * `start` with an id, and otherwise only at the answer's first part that is not transient (its
 * first words), so this is what lets the steps show in the answer's own place from the
 * stream's start.
 */
class ChatTransport extends DefaultChatTransport<ClavisChatMessage> {
  protected override processResponseStream(
    stream: ReadableStream<Uint8Array<ArrayBufferLike>>,
  ): ReadableStream<UIMessageChunk> {
    return super.processResponseStream(stream).pipeThrough(
      new TransformStream<UIMessageChunk, UIMessageChunk>({
        transform(chunk, controller) {
          controller.enqueue(
            chunk.type === "start" && chunk.messageId === undefined
              ? { ...chunk, messageId: generateId() }
              : chunk,
          );
        },
      }),
    );
  }
}

/**
 * How useChat asks a question in one Chat Session: a POST of the last user message's text only
 * (`chatQuestion`; the server owns the history), typed JSON for the CSRF check, same-origin
 * through the web-app's rewrite. The answer is the chat service's UI message stream, its `start`
 * given an id for the answer's message (ChatTransport).
 */
export function createChatTransport(
  orgId: string,
  repoId: string,
  sessionId: string,
): DefaultChatTransport<ClavisChatMessage> {
  return new ChatTransport({
    api: apiPath(chatMessagesApiPath(orgId, repoId, sessionId)),
    credentials: "same-origin",
    fetch: questionFetch,
    prepareSendMessagesRequest: ({ messages }) => {
      const last = messages.at(-1);
      const question: ChatQuestion = { text: last?.role === "user" ? messageText(last) : "" };
      return {
        body: question,
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
      };
    },
  });
}
