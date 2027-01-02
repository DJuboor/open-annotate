/**
 * The table every list uses. It draws only the rows on screen, so a million tasks scroll as
 * smoothly as ten, and loads the next page before you reach the end.
 */
import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDown, ArrowUp } from "lucide-react";
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { cn } from "@/lib/cn";
import { PHONE, useMedia, usePrinting } from "@/lib/media";
import { Skeleton } from "./feedback";
import { Checkbox } from "./field";
import { Info } from "./info";

export interface Column<Row> {
  id: string;
  header: ReactNode;
  /** Explains the heading to whoever points at the sign after it. */
  about?: ReactNode;
  /** A CSS grid track, such as "minmax(12rem,2fr)" or "7rem". */
  width: string;
  align?: "right";
  cell: (row: Row) => ReactNode;
  /** In the first column: something with a button of its own, before what opens the row. */
  lead?: (row: Row) => ReactNode;
  /** Makes the heading a button that sorts. */
  sortable?: boolean;
  /**
   * Where it goes on a phone, where a row becomes two lines. The first column is the first line and
   * the others follow below it with their heading. aside is for the right end of the first line.
   */
  phone?: "aside" | "bare" | "hidden";
}

export interface Sort {
  column: string;
  descending: boolean;
}

const scrollerOf = (element: HTMLElement | null) =>
  element?.closest<HTMLElement>("[data-scroll]") ?? null;

export function DataTable<Row>({
  rows,
  columns,
  rowKey,
  to,
  onOpen,
  current,
  selected,
  onSelect,
  sort,
  onSort,
  onEndReached,
  loading = false,
  empty,
  rowHeight = 52,
  className,
  label,
}: {
  rows: Row[];
  columns: Column<Row>[];
  rowKey: (row: Row) => string;
  /** Where a click on a row goes. The first column becomes the link. */
  to?: (row: Row) => string;
  /** Or what it does, when details open next to the table. */
  onOpen?: (row: Row) => void;
  /** The row whose details are open. It is marked and stays in view. */
  current?: string | null;
  selected?: ReadonlySet<string>;
  onSelect?: (selected: Set<string>) => void;
  sort?: Sort | null;
  onSort?: (sort: Sort) => void;
  onEndReached?: () => void;
  /** More rows are on their way. */
  loading?: boolean;
  empty?: ReactNode;
  rowHeight?: number;
  className?: string;
  /** Names the table for screen readers. */
  label: string;
}) {
  const isPhone = useMedia(PHONE);
  const isPrinting = usePrinting();
  const body = useRef<HTMLDivElement>(null);
  const anchor = useRef(-1);
  const [offset, setOffset] = useState(0);
  useLayoutEffect(() => {
    const list = body.current;
    const parent = scrollerOf(list);
    if (!list || !parent) return;
    setOffset(
      list.getBoundingClientRect().top - parent.getBoundingClientRect().top + parent.scrollTop,
    );
  }, []);

  const virtual = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollerOf(body.current),
    estimateSize: () => (isPhone ? 76 : rowHeight),
    overscan: isPrinting ? rows.length : 12,
    scrollMargin: offset,
    getItemKey: (i) => rowKey(rows[i]!),
  });
  const visible = virtual.getVirtualItems();
  const lastVisible = visible.at(-1)?.index ?? -1;
  useEffect(() => {
    if (!loading && rows.length > 0 && lastVisible >= rows.length - 20) onEndReached?.();
  }, [lastVisible, loading, rows.length, onEndReached]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: only when another row opens
  useEffect(() => {
    const index = current ? rows.findIndex((r) => rowKey(r) === current) : -1;
    if (index >= 0) virtual.scrollToIndex(index);
  }, [current]);

  if (!loading && rows.length === 0 && empty) return empty;

  const tracks = [selected && "2.25rem", ...columns.map((c) => c.width)].filter(Boolean).join(" ");
  const all = selected && rows.length > 0 && rows.every((r) => selected.has(rowKey(r)));

  /** A click with Shift selects everything between the last click and this one. */
  function pick(index: number, on: boolean, range: boolean): void {
    const next = new Set(selected);
    const from = range && anchor.current >= 0 ? anchor.current : index;
    for (let i = Math.min(from, index); i <= Math.max(from, index); i++) {
      const key = rowKey(rows[i]!);
      if (on) next.add(key);
      else next.delete(key);
    }
    anchor.current = index;
    onSelect?.(next);
  }

  return (
    <div
      role="table"
      aria-label={label}
      aria-rowcount={rows.length}
      className={cn("text-small", className)}
    >
      {(!isPhone || selected) && (
        <div
          role="row"
          className="sticky top-0 z-10 grid h-10 items-center gap-4 bg-canvas px-3 text-caption text-ink-3 print:static"
          style={{ gridTemplateColumns: isPhone ? "2.25rem 1fr" : tracks }}
        >
          {selected && (
            <div role="columnheader" className={cn(isPhone && "col-span-2")}>
              <Checkbox
                aria-label="Select all rows"
                checked={all ? true : selected.size > 0 ? "indeterminate" : false}
                onChange={(on) => onSelect?.(on ? new Set(rows.map(rowKey)) : new Set())}
                className={cn(isPhone && "gap-8.5")} // its text stands above the names
              >
                {isPhone && <span className="text-small">Select all</span>}
              </Checkbox>
            </div>
          )}
          {(isPhone ? [] : columns).map((c) => {
            const active = sort?.column === c.id;
            const Arrow = active && !sort.descending ? ArrowUp : ArrowDown;
            return (
              <div
                key={c.id}
                role="columnheader"
                aria-sort={active ? (sort.descending ? "descending" : "ascending") : undefined}
                className={cn(
                  "min-w-0 font-[540]",
                  // A sign that does not fit reaches into the gap instead of being cut off.
                  c.about ? "flex items-center gap-0.5 whitespace-nowrap" : "truncate",
                  c.align === "right" && "justify-end text-right",
                )}
              >
                {c.sortable && onSort ? (
                  <button
                    type="button"
                    onClick={() =>
                      onSort({ column: c.id, descending: active ? !sort.descending : true })
                    }
                    className={cn(
                      "group inline-flex items-center gap-1 rounded-xs hover:text-ink",
                      active && "text-ink",
                      c.align === "right" && "flex-row-reverse",
                    )}
                  >
                    {c.header}
                    <Arrow
                      aria-hidden
                      className={cn("size-3", !active && "opacity-0 group-hover:opacity-60")}
                    />
                  </button>
                ) : (
                  c.header || <span className="sr-only">Actions</span>
                )}
                <Info className="-my-1">{c.about}</Info>
              </div>
            );
          })}
        </div>
      )}
      <div
        ref={body}
        role="rowgroup"
        className="relative print:h-auto!"
        style={{ height: virtual.getTotalSize() }}
      >
        {visible.map(({ index, key, start }) => {
          const row = rows[index]!;
          const on = selected?.has(rowKey(row));
          const target = "min-w-0 truncate rounded-xs text-left after:absolute after:inset-0";
          const first = columns[0]!.cell(row);
          const link = to ? (
            // From one row to the next, what is open beside the table stays open: that is no step.
            <Link to={to(row)} replace={!!current} className={target}>
              {first}
            </Link>
          ) : onOpen ? (
            <button type="button" onClick={() => onOpen(row)} className={target}>
              {first}
            </button>
          ) : (
            first
          );
          const lead = columns[0]!.lead?.(row);
          const title = lead ? (
            <>
              <span className="relative z-1 mr-3 flex shrink-0">{lead}</span>
              {link}
            </>
          ) : (
            link
          );
          return (
            <div
              key={key}
              ref={isPhone ? virtual.measureElement : undefined}
              data-index={index}
              role="row"
              aria-rowindex={index + 1}
              aria-selected={on}
              aria-current={rowKey(row) === current || undefined}
              className={cn(
                "group absolute inset-x-0 top-0 grid items-center gap-x-4 rounded-sm px-3 transition-colors",
                "print:transform-none! print:relative print:break-inside-avoid",
                "after:pointer-events-none after:absolute after:inset-x-3 after:bottom-0 after:h-px after:bg-line",
                (to || onOpen) && "hover:bg-hover",
                on && "bg-accent-soft hover:bg-accent-soft",
                rowKey(row) === current && !on && "bg-pressed hover:bg-pressed",
              )}
              style={{
                gridTemplateColumns: isPhone ? (selected ? "2.25rem 1fr" : "1fr") : tracks,
                height: isPhone ? undefined : rowHeight,
                transform: `translateY(${start - offset}px)`,
              }}
            >
              {selected && (
                <div
                  role="cell"
                  className="relative z-1"
                  onClickCapture={(e) => {
                    e.stopPropagation();
                    e.preventDefault();
                    pick(index, !on, e.shiftKey);
                  }}
                >
                  <Checkbox aria-label="Select row" checked={!!on} onChange={() => {}} />
                </div>
              )}
              {isPhone ? (
                <PhoneRow row={row} columns={columns} title={title} />
              ) : (
                columns.map((c, i) => (
                  <div
                    key={c.id}
                    role="cell"
                    className={cn(
                      "flex min-w-0 items-center truncate",
                      i === 0 && "font-[540]",
                      c.align === "right" && "num justify-end",
                    )}
                  >
                    {i === 0 ? title : c.cell(row)}
                  </div>
                ))
              )}
            </div>
          );
        })}
      </div>
      {loading &&
        Array.from({ length: rows.length ? 2 : 6 }, (_, i) => (
          <div
            key={i}
            className="grid items-center gap-4 px-3"
            style={{ gridTemplateColumns: isPhone ? "1fr" : tracks, height: rowHeight }}
          >
            {selected && !isPhone && <span />}
            {(isPhone ? columns.slice(0, 1) : columns).map((c) => (
              <Skeleton key={c.id} className="h-3.5 w-3/5" />
            ))}
          </div>
        ))}
    </div>
  );
}

/** A row on a phone: what it is and its state in the first line, the rest in the second. */
function PhoneRow<Row>({
  row,
  columns,
  title,
}: {
  row: Row;
  columns: Column<Row>[];
  title: ReactNode;
}) {
  const others = columns.slice(1);
  const aside = others.filter((c) => c.phone === "aside");
  const below = others.filter((c) => c.phone !== "aside" && c.phone !== "hidden");
  return (
    <div className={cn("flex min-w-0 flex-col gap-1", below.length ? "py-3.5" : "py-1")}>
      <div className="flex min-w-0 items-center gap-3">
        <div role="cell" className="flex min-w-0 flex-1 items-center font-[560] text-body">
          {title}
        </div>
        {aside.map((c) => (
          <div key={c.id} role="cell" className="flex shrink-0 items-center">
            {c.cell(row)}
          </div>
        ))}
      </div>
      {below.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-ink-2">
          {below.map((c) => (
            <div
              key={c.id}
              role="cell"
              className="num flex min-w-0 max-w-full items-center gap-1.5"
            >
              {c.phone !== "bare" && c.header && <span className="text-ink-3">{c.header}</span>}
              {c.cell(row)}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** Lifts controls inside a row above the link that covers it. */
export function RowActions({ children }: { children: ReactNode }) {
  return <div className="relative z-1 flex items-center gap-1">{children}</div>;
}
