import { ChevronDown } from "lucide-react";
import { type CSSProperties, type ReactNode, useState } from "react";
import { cn } from "@/lib/cn";

/**
 * A part of the right side. On a wide screen it is a card that is only as high as what is in it,
 * and on a phone a section of the sheet. What may be long scrolls inside of it.
 */
export const CARD =
  "flex min-h-0 flex-col border-b last:border-b-0 in-data-[cards]:border-b-0 in-data-[cards]:rounded-md in-data-[cards]:bg-surface in-data-[cards]:shadow-card";

export function Card({
  label,
  title,
  actions,
  children,
  className,
  style,
}: {
  /** What a screen reader calls it. */
  label?: string;
  /** Only where its content does not say what it is. */
  title?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  style?: CSSProperties;
}) {
  return (
    <section aria-label={label} className={cn(CARD, className)} style={style}>
      {(title || actions) && (
        <header className="flex h-10 shrink-0 items-center gap-1 pr-1.5 pl-3.5">
          <h2 className="min-w-0 flex-1 truncate font-[620]">{title}</h2>
          {actions}
        </header>
      )}
      {children}
    </section>
  );
}

/** What somebody folded away stays so in the next task. */
const folded = new Set<string>();

/** A card with a heading that folds it away. */
export function PanelSection({
  title,
  name,
  count,
  actions,
  children,
  className,
}: {
  title: string;
  /** What to remember it by, where the title changes. */
  name?: string;
  count?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  const key = name ?? title;
  const [open, setOpen] = useState(!folded.has(key));
  const fold = () => {
    if (open) folded.add(key);
    else folded.delete(key);
    setOpen(!open);
  };
  return (
    <section className={cn(CARD, "shrink-0", open && className)}>
      <header className="flex h-10 shrink-0 items-center gap-1 pr-2 pl-3.5">
        <button
          type="button"
          aria-expanded={open}
          onClick={fold}
          className="group/fold flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-xs text-left font-[620] text-small"
        >
          <span className="truncate">{title}</span>
          {count != null && <span className="num font-[480] text-ink-3">{count}</span>}
          <ChevronDown
            aria-hidden
            className={cn(
              "size-3.5 shrink-0 text-ink-3 transition-[rotate,opacity] pointer-fine:group-hover/fold:opacity-100",
              open ? "pointer-fine:opacity-0" : "-rotate-90",
            )}
          />
        </button>
        {open && actions}
      </header>
      {open && children}
    </section>
  );
}
