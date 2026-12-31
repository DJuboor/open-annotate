/** What photos and lists have in common: a search and filters above, and room for details beside. */
import type { ReactNode } from "react";
import { cn } from "@/lib/cn";
import { type Filter, FilterButton, FilterChips } from "@/ui";

export function Frame({
  search,
  filters,
  buttons,
  hasDetails,
  children,
}: {
  search: ReactNode;
  filters: Filter[];
  /** At the right of the filters. */
  buttons: ReactNode;
  /** Something is open at the right, and what is behind it would be out of sight. */
  hasDetails?: boolean;
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        "flex min-h-full flex-col px-4 pt-2 pb-10 sm:px-6",
        hasDetails && "xl:pr-[32rem]",
      )}
    >
      <div className="flex flex-wrap items-center gap-2 pb-3">
        {search}
        <FilterChips filters={filters}>
          <FilterButton filters={filters} />
        </FilterChips>
        <span className="ml-auto flex items-center gap-2">{buttons}</span>
      </div>
      {children}
    </div>
  );
}
