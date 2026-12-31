/** Something that few people need, behind one line at the end of a page. */
import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/lib/cn";

export function Disclosure({
  title,
  children,
  className,
}: {
  title: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <details className={cn("group/more", className)}>
      <summary className="-ml-1.5 inline-flex cursor-pointer list-none items-center gap-1.5 rounded-sm px-1.5 py-1 font-[540] text-ink-2 text-small hover:text-ink pointer-coarse:py-3 [&::-webkit-details-marker]:hidden">
        <ChevronRight
          className="size-4 transition-transform group-open/more:rotate-90"
          aria-hidden
        />
        {title}
      </summary>
      <div className="pt-3">{children}</div>
    </details>
  );
}
