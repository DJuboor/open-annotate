/** The field for the next message. It has the caret as soon as it is somebody's turn. */
import { ArrowUp } from "lucide-react";
import { useEffect, useRef } from "react";
import { useStore } from "zustand";
import { cn } from "@/lib/cn";
import { useShortcuts } from "@/lib/shortcuts";
import { Button, Kbd, Textarea } from "@/ui";
import { useInstructions } from "../panels/Instructions";
import { onButton } from "../reading";
import type { Talk } from "./talk";

/** Under a thumb, Enter makes a line, as in every other messenger, and the button sends. */
const TOUCH = "(pointer: coarse)";

export function Composer({
  talk,
  ready,
  first,
  className,
}: {
  talk: Talk;
  /** Nothing else is open, so the caret comes here by itself. */
  ready: boolean;
  first: boolean;
  className?: string;
}) {
  const draft = useStore(talk.store, (s) => s.draft);
  const problem = useStore(talk.store, (s) => s.problem);
  const field = useRef<HTMLDivElement>(null);
  const input = () => field.current?.querySelector("textarea");
  const reading = useInstructions().isOpen;
  // biome-ignore lint/correctness/useExhaustiveDependencies: only when it becomes ready
  useEffect(() => {
    if (!ready || matchMedia(TOUCH).matches) return;
    if (reading)
      input()?.blur(); // Escape closes the instructions then
    else input()?.focus({ preventScroll: true });
  }, [ready, reading]);
  useShortcuts([
    {
      keys: "enter",
      label: "Write the next message",
      group: "Conversation",
      when: (e) => !onButton(e),
      run: () => input()?.focus({ preventScroll: true }),
    },
  ]);
  return (
    <div
      className={cn(
        "group/write mx-auto w-full max-w-[47rem] shrink-0 px-5 pt-1 pb-4 max-md:px-3",
        className,
      )}
    >
      {problem && (
        <p role="alert" className="px-1 pb-2 text-bad">
          {problem}
        </p>
      )}
      <div ref={field} className="relative">
        <Textarea
          rows={1}
          aria-label="Your message"
          placeholder={first ? "Write the first message" : "Write a message"}
          enterKeyHint={matchMedia(TOUCH).matches ? "enter" : "send"}
          value={draft}
          onChange={(e) => talk.type(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter" || e.shiftKey || e.altKey || e.metaKey || e.ctrlKey) return;
            if (matchMedia(TOUCH).matches) return;
            e.preventDefault();
            void talk.send();
          }}
          className="max-h-[40vh] rounded-lg py-3.5 pr-14 pl-4 text-reading leading-6 shadow-card"
        />
        <Button
          variant="primary"
          aria-label="Send"
          disabled={!draft.trim()}
          onClick={() => void talk.send()}
          className="absolute right-2 bottom-2.5 size-9.5 rounded-full px-0 pointer-coarse:size-10"
        >
          <ArrowUp aria-hidden />
        </Button>
      </div>
      <p className="mt-2 flex justify-center gap-4 text-caption text-ink-3 pointer-coarse:hidden">
        <span className="group-focus-within/write:hidden">
          <Kbd keys="enter" /> to write
        </span>
        <span className="hidden group-focus-within/write:inline">
          <Kbd keys="enter" /> sends
        </span>
        <span className="hidden group-focus-within/write:inline">
          <Kbd keys="shift+enter" /> new line
        </span>
      </p>
    </div>
  );
}
