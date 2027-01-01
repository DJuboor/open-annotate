/** A better answer that a person writes in the place of a model's. The conversation goes on with it. */
import { useEffect, useRef, useState } from "react";
import { useShortcuts } from "@/lib/shortcuts";
import { Button, Textarea, Tooltip, toastError } from "@/ui";
import type { Talk } from "./talk";

/** The field, in the place of the answer and with its words. */
export function BetterField({ talk, text }: { talk: Talk; text: string }) {
  const field = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const area = field.current!.querySelector("textarea")!;
    area.focus({ preventScroll: true });
    // The caret stands where it can be seen: at the beginning, or at the end for who has read on.
    const pane = area.closest("[data-scroll]")!;
    const isAtTop = area.getBoundingClientRect().top >= pane.getBoundingClientRect().top;
    const at = isAtTop ? 0 : area.value.length;
    area.setSelectionRange(at, at);
  }, []);
  return (
    <div ref={field} className="-mx-4 max-md:-mx-2">
      <Textarea
        aria-label="Better answer"
        rows={1}
        value={text}
        onChange={(e) => talk.rewrite(e.target.value)}
        className="max-h-none rounded-lg px-4 py-3.5 text-reading leading-[1.65] max-md:px-3"
      />
    </div>
  );
}

/** What ends writing, in the place of the field for the next message. */
export function BetterButtons({
  talk,
  text,
  response,
}: {
  talk: Talk;
  text: string;
  /** The answer in whose place it stands. */
  response: string;
}) {
  const [busy, setBusy] = useState(false);
  const save = async () => {
    if (busy || !text.trim()) return;
    setBusy(true);
    try {
      await talk.choose(response, text.trim());
      talk.rewrite(null);
    } catch (error) {
      toastError(error);
    }
    setBusy(false);
  };
  useShortcuts(
    [
      {
        keys: "mod+enter",
        label: "Save the better answer",
        group: "Conversation",
        inFields: true,
        run: () => void save(),
      },
      { keys: "escape", inFields: true, run: () => talk.rewrite(null) },
    ],
    true,
    true,
  );
  return (
    <div className="flex items-center gap-2 py-3">
      <Tooltip content="The conversation goes on with your answer" keys="mod+enter">
        <Button
          variant="primary"
          loading={busy}
          disabled={!text.trim()}
          onClick={() => void save()}
        >
          Save this answer
        </Button>
      </Tooltip>
      <Tooltip content="Keep the answer of the model" keys="escape">
        <Button onClick={() => talk.rewrite(null)}>Cancel</Button>
      </Tooltip>
    </div>
  );
}
