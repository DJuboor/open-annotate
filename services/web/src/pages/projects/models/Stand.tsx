/** One strong number, what it means, and next to it what explains it. Every state of a model has this form. */
import type { ReactNode } from "react";
import { cn } from "@/lib/cn";

export function Stand({
  before,
  number,
  after,
  note,
  children,
  aside,
  action,
  className,
}: {
  before?: ReactNode;
  number: string;
  after: ReactNode;
  /** What people have to know about the number itself, right below it. */
  note?: ReactNode;
  children?: ReactNode;
  aside?: ReactNode;
  /** The next step. On phones the part with buttons stays at the lower edge. */
  action?: ReactNode;
  className?: string;
}) {
  return (
    // On phones the parts follow each other: number, picture, choices.
    <div
      className={cn(
        "flex flex-col gap-x-14 gap-y-7 lg:grid lg:grid-cols-[minmax(0,25rem)_minmax(0,1fr)] lg:grid-rows-[auto_1fr]",
        className,
      )}
    >
      <div>
        <p aria-live="polite" aria-atomic>
          {before && <span className="block font-[600] text-heading">{before} </span>}
          <span className="num mt-3 block font-[680] text-[5.5rem] leading-[0.86] tracking-[-0.055em] sm:text-[7.5rem]">
            {number}
          </span>
          <span className="num mt-4 block text-pretty font-[600] text-heading"> {after}</span>
        </p>
        {note && <div className="mt-6">{note}</div>}
      </div>
      <div className="min-w-0 lg:col-start-2 lg:row-span-2 lg:row-start-1">{aside}</div>
      <div className="space-y-5 max-lg:contents">
        <div className="space-y-5 empty:hidden">{children}</div>
        {action && (
          <div className="max-md:contents max-md:[&>:is(button,:has(button))]:sticky max-md:[&>:is(button,:has(button))]:bottom-3 max-md:[&>:is(button,:has(button))]:z-10 max-md:[&_button]:w-full">
            {action}
          </div>
        )}
      </div>
    </div>
  );
}
