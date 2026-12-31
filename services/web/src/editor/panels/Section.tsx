import { ChevronDown } from "lucide-react";
import { type ReactNode, useState } from "react";
import { cn } from "@/lib/cn";

/** What somebody folded away stays so in the next task. */
const folded = new Set<string>();

/** A part of the right panel with a heading. It can be folded away. */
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
    <section className={cn("flex shrink-0 flex-col border-b last:border-b-0", open && className)}>
      <header className="flex h-11 shrink-0 items-center gap-1 pr-2.5 pl-3.5">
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
