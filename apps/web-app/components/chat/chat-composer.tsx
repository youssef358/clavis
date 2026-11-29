"use client";

import { CHAT_QUESTION_MAX_CHARS } from "@clavis/shared";
import { SendHorizontal, Square } from "lucide-react";
import { type KeyboardEvent, type RefObject, useEffect, useRef } from "react";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupTextarea,
} from "@/components/ui/input-group";
import { Kbd } from "@/components/ui/kbd";

/**
 * The question box of a Chat Session: one bordered group holding the textarea, the keys that
 * send, and Send, or Stop while an answer is on its way. The group draws the brand's focus ring
 * when the textarea has keyboard focus, and the textarea draws none of its own.
 *
 * The textarea is never disabled: the member may write the next question while an answer
 * streams, and onSend decides whether it can go. The group would dim itself, Stop included,
 * whenever it holds a disabled control, so it keeps its full colour, and a disabled Send dims
 * only itself. Enter sends; Shift+Enter, and the Enter that ends an IME composition, add a
 * line. When an answer ends while nothing else has the focus (the page itself, or the button
 * that was clicked: Send and Stop are one button whose words change), the focus comes back
 * here; anywhere else the member moved it, it stays. `box`, when given, is the textarea, for a
 * caller that puts text in it and the focus after it.
 */
export function ChatComposer({
  value,
  onChange,
  onSend,
  onStop,
  busy,
  placeholder,
  box: given,
}: {
  value: string;
  onChange: (value: string) => void;
  onSend: () => void;
  onStop: () => void;
  busy: boolean;
  placeholder: string;
  box?: RefObject<HTMLTextAreaElement | null>;
}) {
  const own = useRef<HTMLTextAreaElement>(null);
  const box = given ?? own;
  const action = useRef<HTMLButtonElement>(null);
  const wasBusy = useRef(busy);

  useEffect(() => {
    const ended = wasBusy.current && !busy;
    wasBusy.current = busy;
    const textarea = box.current;
    if (!ended || !textarea) return;
    const focused = document.activeElement;
    if (focused === null || focused === document.body || focused === action.current) {
      textarea.focus();
    }
  }, [busy, box]);

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    // Safari ends the composition before the Enter that confirms a candidate; that Enter's
    // keyCode is 229.
    const composing = event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229;
    if (event.key !== "Enter" || event.shiftKey || composing) return;
    event.preventDefault();
    onSend();
  }

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        onSend();
      }}
    >
      <label htmlFor="chat-question" className="sr-only">
        Your question
      </label>
      <InputGroup className="has-disabled:bg-transparent has-disabled:opacity-100 dark:has-disabled:bg-input/30">
        <InputGroupTextarea
          ref={box}
          id="chat-question"
          name="question"
          rows={3}
          maxLength={CHAT_QUESTION_MAX_CHARS}
          value={value}
          placeholder={placeholder}
          aria-describedby="chat-question-keys"
          className="max-h-48 px-3"
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={onKeyDown}
        />
        <InputGroupAddon align="block-end" className="justify-between gap-3">
          <p id="chat-question-keys" className="text-xs font-normal">
            <Kbd>Enter</Kbd> sends · <Kbd>Shift</Kbd>+<Kbd>Enter</Kbd> adds a line
          </p>
          {busy ? (
            <InputGroupButton ref={action} variant="outline" size="sm" onClick={onStop}>
              <Square aria-hidden />
              Stop
            </InputGroupButton>
          ) : (
            <InputGroupButton
              ref={action}
              type="submit"
              variant="default"
              size="sm"
              disabled={value.trim() === ""}
            >
              <SendHorizontal aria-hidden />
              Send
            </InputGroupButton>
          )}
        </InputGroupAddon>
      </InputGroup>
    </form>
  );
}
