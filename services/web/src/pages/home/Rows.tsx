/** How the first page shows things to do: large cards with their pictures, or rows. */
import type { ReactNode } from "react";
import { Link } from "react-router";
import { cn } from "@/lib/cn";
import { ButtonLink, Cover, type ItemLook, type Modality } from "@/ui";

/** Lies on its side while it is alone, and stands upright next to others. */
export const CARDS = (n: number): string =>
  cn(
    "grid gap-5",
    n === 1 && "sm:[&>*]:flex-row sm:[&>*>:first-child]:flex-1",
    n === 2 && "md:grid-cols-2",
    n > 2 && "sm:grid-cols-[repeat(auto-fit,minmax(19rem,1fr))]",
  );

/** Something to do, shown with the items it is about. */
export function BigCard({
  looks,
  modality,
  title,
  to,
  note,
  children,
}: {
  looks: ItemLook[];
  modality?: Modality;
  title: ReactNode;
  /** Where a click beside the buttons goes. */
  to?: string;
  note?: ReactNode;
  /** What can be done. */
  children: ReactNode;
}) {
  return (
    <article className="relative flex min-w-0 flex-col overflow-hidden rounded-lg bg-surface shadow-card">
      <Cover
        looks={looks}
        modality={modality}
        room={5}
        className="h-46 min-w-0 shrink-0 border-b after:hidden max-sm:h-40"
      />
      <div className="flex min-w-0 flex-1 flex-col justify-between gap-5 p-5 max-sm:gap-4">
        <div>
          <h2 className="line-clamp-3 font-[640] text-[1.25rem] leading-6.5 tracking-[-0.016em] [overflow-wrap:anywhere]">
            {to ? (
              <Link to={to} className="after:absolute after:inset-0 after:rounded-lg">
                {title}
              </Link>
            ) : (
              title
            )}
          </h2>
          {note && <div className="mt-1.5 text-ink-2 [overflow-wrap:anywhere]">{note}</div>}
        </div>
        <div className="relative flex flex-wrap gap-2 self-start max-sm:self-stretch max-sm:[&>*]:flex-1">
          {children}
        </div>
      </div>
    </article>
  );
}

export function Row({
  picture,
  title,
  note,
  children,
}: {
  picture?: ReactNode;
  title: ReactNode;
  note?: ReactNode;
  /** What can be done, at the right. */
  children?: ReactNode;
}) {
  return (
    <div className="relative flex items-center gap-4 py-3 pr-4 pl-3.5 transition-colors hover:bg-hover">
      {picture}
      <div className="min-w-0 flex-1">
        <div className="font-[580] text-body [overflow-wrap:anywhere]">{title}</div>
        {note && (
          <div className="mt-0.5 text-ink-3 text-small [overflow-wrap:anywhere]">{note}</div>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-2">{children}</div>
    </div>
  );
}

/** The button of a row, which the whole row stands for unless it has a link of its own. */
export function RowButton({
  to,
  wholeRow = true,
  label,
  children,
}: {
  to: string;
  wholeRow?: boolean;
  /** Says which row it is, for people who hear the page. */
  label: string;
  children: ReactNode;
}) {
  return (
    <ButtonLink
      to={to}
      size="sm"
      aria-label={label}
      className={wholeRow ? "after:absolute after:inset-0" : "relative"}
    >
      {children}
    </ButtonLink>
  );
}

/** "a · b", without what is missing. */
export function Dots({ children }: { children: ReactNode[] }) {
  return children
    .filter((c) => c !== null && c !== undefined && c !== false && c !== "")
    .map((c, i) => (
      <span key={i}>
        {i > 0 && " · "}
        {c}
      </span>
    ));
}
