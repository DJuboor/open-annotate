import type { CSSProperties, ReactNode } from "react";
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
