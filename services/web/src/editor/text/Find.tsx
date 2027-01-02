/** Searches all texts on the page. */
import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { count } from "@/lib/format";
import { useShortcuts } from "@/lib/shortcuts";
import { IconButton } from "@/ui";
import { useSession } from "../context";
import { markingOf, setCursor, useMarking } from "./marking";
import { currentFind } from "./marks";

/** The button for the bar of an editor. It opens the search, as mod+F does. */
export function Find({ isOnlyKey = false }: { isOnlyKey?: boolean }) {
  const session = useSession();
  const marking = markingOf(session);
  const [open, setOpen] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const find = useMarking((s) => s.find);
  const texts = useMarking((s) => s.texts);
  const found = find?.query ? currentFind(texts, find) : null;

  const show = () => {
    setOpen(true);
    input.current?.select();
  };
  useShortcuts([
    { keys: "mod+f", label: "Find in the text", group: "Text", inFields: true, run: show },
  ]);
  useEffect(() => () => marking.setState({ find: null }), [marking]);

  useEffect(() => {
    if (open) input.current?.focus();
  }, [open]);

  const go = (step: 1 | -1) => {
    if (!find || !found?.count) return;
    marking.setState({
      find: { ...find, index: (find.index + step + found.count) % found.count },
    });
  };
  /** Closing leaves the cursor on the words, ready for a class. */
  const close = () => {
    if (found?.match && !session.state.readOnly)
      setCursor(session, { part: found.match.part, ...found.match.range });
    marking.setState({ find: null });
    setOpen(false);
  };

  if (!open && isOnlyKey) return null;
  if (!open)
    return <IconButton icon={Search} label="Find in the text" keys="mod+f" onClick={show} />;
  return (
    <search className="flex h-9 w-80 items-center gap-0.5 rounded-sm border border-line-2 bg-surface pr-0.5 pl-2.5 focus-within:border-accent max-md:h-11 max-md:w-auto max-md:flex-1 max-md:[&~*]:hidden">
      <Search className="size-3.5 shrink-0 text-ink-3" aria-hidden />
      <input
        ref={input}
        aria-label="Find in the text"
        value={find?.query ?? ""}
        onChange={(e) => marking.setState({ find: { query: e.target.value, index: 0 } })}
        onKeyDown={(e) => {
          if (e.key === "Enter") go(e.shiftKey ? -1 : 1);
          else if (e.key === "Escape") close();
          else return;
          e.preventDefault();
        }}
        className="h-full min-w-0 flex-1 bg-transparent px-1.5 text-small outline-none"
      />
      <span aria-live="polite" className="num whitespace-nowrap text-caption text-ink-3">
        {found &&
          (found.count ? `${count(find!.index + 1)} of ${count(found.count)}` : "Not found")}
      </span>
      <IconButton
        icon={ChevronUp}
        label="Previous"
        keys="shift+enter"
        size="xs"
        disabled={!found?.count}
        onClick={() => go(-1)}
      />
      <IconButton
        icon={ChevronDown}
        label="Next"
        keys="enter"
        size="xs"
        disabled={!found?.count}
        onClick={() => go(1)}
      />
      <IconButton icon={X} label="Close" keys="escape" size="xs" onClick={close} />
    </search>
  );
}
