/** A few words about what to do next. How a tool works is said once, and never again. */
import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { Info } from "@/ui";
import type { LinkMode } from "./session";

const KNOWN = "oa-known-hints";
const READ = 6000; // ms
/** What somebody has read or done in this browser. */
const known = new Set<string>(JSON.parse(localStorage.getItem(KNOWN) ?? "[]") as string[]);

function learn(text: string): void {
  if (!text || known.has(text)) return;
  known.add(text);
  localStorage.setItem(KNOWN, JSON.stringify([...known]));
}

/**
 * The words to show now, or "" when there are none. They go after a while. While something is half
 * done they stay, because there they say how to go on.
 */
export function useHint(
  text: string,
  busy: boolean,
  /** It explains how something works. Who has read or done that does not need it again. */
  once: boolean,
): string {
  const [isOld, setOld] = useState(false);
  const explained = useRef("");
  useEffect(() => {
    setOld(false);
    if (busy) return learn(explained.current);
    explained.current = once ? text : "";
    const timer = setTimeout(() => {
      setOld(true);
      learn(explained.current);
    }, READ);
    return () => clearTimeout(timer);
  }, [text, busy, once]);
  return busy || !(isOld || (once && known.has(text))) ? text : "";
}

/** Over the work, where no bar is below it: on a phone, at the upper edge. */
export function Hint({
  text,
  busy,
  once = false,
  className,
}: {
  text: string;
  busy: boolean;
  once?: boolean;
  className?: string;
}) {
  const shown = useHint(text, busy, once);
  if (!text) return null;
  return (
    <p
      data-hint={shown ? "" : undefined}
      className={cn(
        "-translate-x-1/2 pointer-events-none absolute top-3 left-1/2 z-10 w-max max-w-[92%] text-balance rounded-[14px] bg-ink/88 px-3.5 py-1.5 text-center text-canvas text-caption transition-opacity duration-250",
        !shown && "opacity-0",
        className,
      )}
    >
      {text}
    </p>
  );
}

/** The first sentence of a hint, and the rest for whoever wants to know more. */
export function Told({ text }: { text: string }) {
  const [first, ...more] = text.split(". ");
  return (
    <span className="mr-2 flex min-w-0 items-center gap-0.5 text-ink-2">
      <span className="truncate">{first}</span>
      <Info>{more.join(". ")}</Info>
    </span>
  );
}

/** What to click while labels are linked, once the first one is chosen and before. */
export function linkHint(mode: LinkMode, begun: boolean, click: string): string {
  if (mode === "same") return begun ? `${click} its other mentions` : `${click} the first mention`;
  return begun ? `${click} what it belongs to` : `${click} the first label`;
}
