/** A few words at the edge of the work: what to do next. */
import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import type { LinkMode } from "./session";

/** What somebody has read or done since the page was opened. */
const known = new Set<string>();

/**
 * It goes away after a while, and comes back when something else is to do. While something is half
 * done it stays, because there it says how to get out.
 */
export function Hint({
  text,
  busy,
  touch,
  once = false,
}: {
  text: string;
  busy: boolean;
  touch: boolean;
  /** It explains how something works. Who has read or done that does not need it with every label. */
  once?: boolean;
}) {
  const [isOld, setOld] = useState(false);
  const explained = useRef("");
  useEffect(() => {
    setOld(false);
    if (busy) {
      known.add(explained.current);
      return;
    }
    explained.current = once ? text : "";
    const timer = setTimeout(() => {
      setOld(true);
      known.add(explained.current);
    }, 6000);
    return () => clearTimeout(timer);
  }, [text, busy, once]);
  const isGone = !busy && (isOld || (once && known.has(text)));
  if (!text) return null;
  return (
    <p
      data-hint={touch || isGone ? undefined : ""} // messages keep clear of it
      className={cn(
        "-translate-x-1/2 pointer-events-none absolute left-1/2 z-40 w-max max-w-[92%] text-balance rounded-[14px] bg-ink/88 px-3.5 py-1.5 text-center text-canvas text-caption transition-opacity duration-250",
        touch ? "top-3" : "bottom-3",
        isGone && "opacity-0",
      )}
    >
      {text}
    </p>
  );
}

/** What to click while labels are linked, once the first one is chosen and before. */
export function linkHint(mode: LinkMode, begun: boolean, click: string): string {
  if (mode === "same")
    return begun
      ? `${click} everything that is the same thing`
      : `${click} the first mention of something`;
  if (!begun) return `${click} the label that belongs to another one`;
  const more = mode === "pairs" && click === "Click" ? ", with Shift to link it to several" : "";
  return `${click} the label it belongs to${more}`;
}
