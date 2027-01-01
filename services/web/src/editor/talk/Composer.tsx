/** The field for the next message, with what else can be done about the last one. */
import { ArrowUp, PenLine, Undo2 } from "lucide-react";
import type { MouseEvent, ReactNode, RefObject } from "react";
import { useStore } from "zustand";
import { useShortcuts } from "@/lib/shortcuts";
import { Button, Kbd, Textarea, TextButton, Tooltip } from "@/ui";
import { onButton } from "../reading";
import type { Talk } from "./talk";

/** Under a thumb, Enter makes a line, as in every other messenger, and the button sends. */
const TOUCH = "(pointer: coarse)";

/** On a phone a button would move away when the field loses the keyboard before the click. */
const keepKeyboard = (e: MouseEvent) => e.preventDefault();

export function Composer({
  talk,
  field,
  isFirst,
  isReady,
  isAsked,
  onEarly,
  onFocus,
  onBlur,
  children,
}: {
  talk: Talk;
  field: RefObject<HTMLDivElement | null>;
  isFirst: boolean;
  /** The last answers are judged, so the message can be sent. */
  isReady: boolean;
  /** Something about the last answers is open, and Enter belongs to that. */
  isAsked: boolean;
  /** Somebody wants to send before that. */
  onEarly: () => void;
  onFocus: () => void;
  onBlur: () => void;
  /** Buttons below the field. */
  children?: ReactNode;
}) {
  const draft = useStore(talk.store, (s) => s.draft);
  const sending = useStore(talk.store, (s) => s.sending);
  const problem = useStore(talk.store, (s) => s.problem);
  const suggested = useStore(talk.store, (s) => s.suggested);
  const hasNoAnswer = !!suggested && draft.trim() !== suggested.message;
  const isTouch = matchMedia(TOUCH).matches;
  const input = () => field.current?.querySelector("textarea");
  useShortcuts([
    {
      keys: "enter",
      label: "Write the next message",
      group: "Conversation",
      when: (e) => !isAsked && !onButton(e),
      run: () => input()?.focus({ preventScroll: true }),
    },
  ]);
  const send = () => {
    if (!isReady) return onEarly();
    if (hasNoAnswer) return;
    // What is pressed next judges the answers.
    (document.activeElement as HTMLElement | null)?.blur();
    void talk.send();
  };
  return (
    <div className="group/write pt-1 pb-3">
      {problem && (
        <p role="alert" className="px-1 pb-2 text-bad">
          {problem}
        </p>
      )}
      {hasNoAnswer && !sending && (
        <p role="status" className="px-1 pb-2 text-ink-2 text-pretty" onMouseDown={keepKeyboard}>
          {suggested.note}{" "}
          {suggested.message && (
            <TextButton onClick={() => talk.takeSuggested()}>Put it back</TextButton>
          )}
        </p>
      )}
      <div ref={field} className="relative">
        <Textarea
          rows={1}
          aria-label="Your message"
          placeholder={isFirst ? "Write the first message" : "Write a message"}
          enterKeyHint={isTouch ? "enter" : "send"}
          value={draft}
          // The words that are on their way are kept until the server has them.
          readOnly={sending}
          onFocus={onFocus}
          onBlur={onBlur}
          onChange={(e) => {
            onFocus(); // they may have scrolled back with the caret here
            talk.type(e.target.value);
          }}
          onKeyDown={(e) => {
            if (e.key !== "Enter" || e.shiftKey || e.altKey) return;
            // Many send with Cmd+Enter. Without words it submits, as everywhere else.
            const isMod = e.metaKey || e.ctrlKey;
            if (isMod ? !draft.trim() : isTouch) return;
            e.preventDefault();
            if (draft.trim() || !isReady) send();
          }}
          className="max-h-[40vh] rounded-lg py-3.5 pr-14 pl-4 text-reading leading-6 shadow-card"
        />
        <Button
          variant="primary"
          aria-label="Send"
          disabled={!draft.trim() || !isReady || hasNoAnswer}
          onMouseDown={keepKeyboard}
          onClick={send}
          className="absolute right-2 bottom-2.5 size-9.5 rounded-full px-0 pointer-coarse:size-10"
        >
          <ArrowUp aria-hidden />
        </Button>
      </div>
      {/* While the keyboard of a phone is open, its room is for the words. */}
      <div className="mt-1.5 flex min-h-7 items-center gap-1 text-caption text-ink-3 pointer-coarse:group-has-[textarea:focus]/write:hidden">
        {children}
        <span className="flex flex-1 justify-end gap-4 pointer-coarse:hidden">
          {!isAsked && (
            <span className="group-focus-within/write:hidden">
              <Kbd keys="enter" /> to write
            </span>
          )}
          <span className="hidden group-focus-within/write:inline">
            <Kbd keys="enter" /> sends
          </span>
          <span className="hidden group-focus-within/write:inline">
            <Kbd keys="shift+enter" /> new line
          </span>
        </span>
      </div>
    </div>
  );
}

/** What can be done about the last message. It stands in one place, however long the answers are. */
export function LastMessage({
  hasBetter,
  onBetter,
  onTakeBack,
}: {
  /** A better answer is there already, and can be changed. */
  hasBetter: boolean;
  /** null as long as it is open which answer it would replace. Left out where nobody writes any. */
  onBetter?: (() => void) | null;
  /** null while answers are being written. */
  onTakeBack: (() => void) | null;
}) {
  return (
    <>
      {onBetter !== undefined && (
        <Tooltip content="Write it as it should be" keys="e">
          <Button
            size="xs"
            variant="ghost"
            icon={PenLine}
            disabled={!onBetter}
            onClick={() => onBetter?.()}
          >
            {hasBetter ? "Change your answer" : "Write a better answer"}
          </Button>
        </Tooltip>
      )}
      <Tooltip content="Take your last message back" keys="shift+backspace">
        <Button
          size="xs"
          variant="ghost"
          icon={Undo2}
          disabled={!onTakeBack}
          onClick={() => onTakeBack?.()}
        >
          Take back
        </Button>
      </Tooltip>
    </>
  );
}
