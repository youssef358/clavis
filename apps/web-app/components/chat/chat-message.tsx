import type { ChatAnswerMetadata } from "@clavis/shared";
import { CircleAlert, Info } from "lucide-react";
import { memo } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Bubble, BubbleContent } from "@/components/ui/bubble";
import { Message, MessageContent } from "@/components/ui/message";
import { WikiMarkdown } from "@/components/wiki/markdown";
import { messageText, type ClavisChatMessage } from "@/lib/chat";
import type { ChatSteps } from "@/lib/chat-steps";
import type { WikiBase } from "@/lib/wiki/paths";
import { AnswerSources } from "./answer-sources";
import { AnswerSteps } from "./answer-steps";
import { ChatStopped } from "./chat-status";

/**
 * Why an answer is not a plain answer from the code: the member stopped it, it stopped before it
 * was finished, or it failed, and whether it came from the wiki only, which a stopped, unfinished
 * or failed answer says too. Each sentence is the server's, which is never a provider's
 * response; an answer that finished from the wiki only has one notice, said once.
 */
function AnswerNotices({ metadata }: { metadata: ChatAnswerMetadata }) {
  const { notice, wikiOnly } = metadata;
  const failed = metadata.outcome === "failed";
  const Icon = failed ? CircleAlert : Info;
  return (
    <>
      {notice ? (
        <Alert variant={failed ? "destructive" : "default"}>
          <Icon aria-hidden />
          <AlertDescription>{notice.message}</AlertDescription>
        </Alert>
      ) : null}
      {wikiOnly && wikiOnly.code !== notice?.code ? (
        <Alert>
          <Info aria-hidden />
          <AlertDescription>{wikiOnly.message}</AlertDescription>
        </Alert>
      ) : null}
    </>
  );
}

/**
 * One message of a Chat Session. A question is the member's own text in a muted bubble on the
 * right, shown as written, never as markdown. An answer fills the column: it is model output
 * steered by repository content, so it renders with the wiki's rules, in the renderer's chat
 * variant (its headings one level down, so none is a page title), against the Organization's
 * wiki and the pinned revision's pages. While it comes, `steps` (the answer on its way, alone)
 * says what it is doing, in its place and then above its text (AnswerSteps). Once the answer is
 * finished its metadata adds its notices, if any, then its Sources (AnswerSources): code ranges
 * grouped by file, linked to GitHub at the pinned commit through citationUrl, and wiki pages
 * linked to their page; an answer the member stopped in this visit (`stopped`), which got no
 * metadata, says so instead. Nothing the model wrote becomes a deep link. Who said what is also
 * said in words, for a screen reader; an answer says it once it has text, metadata or a stop, not
 * while it holds only its steps, so the conversation's log does not announce an answer that has
 * nothing to read yet.
 *
 * Memoised: while an answer streams, the chat renders again with each piece of it, and an
 * earlier message, whose props have not changed, is left as it is rather than parsed and
 * highlighted again, its links remounted and a focused one's focus lost.
 */
export const ChatMessage = memo(function ChatMessage({
  message,
  base,
  slugs,
  fullName,
  commitSha,
  steps = null,
  stopped = false,
}: {
  message: ClavisChatMessage;
  base: WikiBase;
  slugs: ReadonlySet<string>;
  fullName: string;
  commitSha: string;
  steps?: ChatSteps | null;
  stopped?: boolean;
}) {
  const text = messageText(message);

  if (message.role === "user") {
    return (
      <Message align="end">
        <MessageContent>
          <Bubble variant="muted" align="end">
            <BubbleContent className="whitespace-pre-wrap">
              <span className="sr-only">You asked: </span>
              {text}
            </BubbleContent>
          </Bubble>
        </MessageContent>
      </Message>
    );
  }

  const metadata = message.metadata;
  return (
    <Message align="start">
      <MessageContent>
        {text || metadata || stopped ? <span className="sr-only">Clavis answered:</span> : null}
        {steps ? <AnswerSteps steps={steps} writing={text !== ""} /> : null}
        {text ? <WikiMarkdown markdown={text} base={base} slugs={slugs} variant="chat" /> : null}
        {metadata ? (
          <>
            <AnswerNotices metadata={metadata} />
            <AnswerSources
              metadata={metadata}
              base={base}
              slugs={slugs}
              fullName={fullName}
              commitSha={commitSha}
            />
          </>
        ) : stopped ? (
          <ChatStopped />
        ) : null}
      </MessageContent>
    </Message>
  );
});
