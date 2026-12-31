/** Amounts by name, largest first, and how two sets of names meet. */
import { type ReactNode, useRef, useState } from "react";
import { Link } from "react-router";
import { cn } from "@/lib/cn";
import { count } from "@/lib/format";
import { useMedia } from "@/lib/media";
import { Button } from "../button";

/** A name, a bar and a number in each row. Every value is written out, so it needs no table. */
export function RankedBars({
  rows,
  format = count,
  max,
  label,
  className,
}: {
  rows: {
    id: string;
    name: ReactNode;
    value: number;
    /** Of the class it is about. Without one, all bars have the same. */
    color?: string | null;
    note?: ReactNode;
    /** What is behind it. */
    to?: string;
  }[];
  format?: (value: number) => string;
  /** The end of the scale, for shares that have one. */
  max?: number;
  label: string;
  className?: string;
}) {
  const most = max ?? Math.max(...rows.map((r) => r.value), 0);
  return (
    <ul
      aria-label={label}
      className={cn(
        "grid grid-cols-[minmax(8rem,2fr)_minmax(4rem,3fr)_auto] gap-x-4 text-small",
        className,
      )}
    >
      {rows.map((r) => {
        const content = (
          <>
            {/* Long names take a second line: cut off, two of them can look the same. */}
            <span className="min-w-0 py-1 text-left leading-snug [&_.truncate]:whitespace-normal [overflow-wrap:anywhere]">
              {r.name}
            </span>
            <span className="flex h-3 min-w-0 items-center">
              <span
                className="h-3 rounded-r-[4px] rounded-l-[1px] bg-accent transition-[background-color,width] group-hover:bg-accent-2"
                style={{
                  background: r.color ?? undefined,
                  width: most ? `max(${r.value ? 2 : 0}px, ${(r.value / most) * 100}%)` : 0,
                }}
              />
            </span>
            <span className="num text-right">
              {format(r.value)}
              {r.note && <span className="ml-2 text-ink-3">{r.note}</span>}
            </span>
          </>
        );
        // Rows share the columns of the list, so all bars start at the same line.
        const look =
          "group col-span-3 grid min-h-9 grid-cols-subgrid items-center rounded-sm px-2 pointer-coarse:min-h-11";
        return (
          <li key={r.id} className="col-span-3 grid grid-cols-subgrid">
            {r.to ? (
              <Link to={r.to} viewTransition className={cn(look, "hover:bg-hover")}>
                {content}
              </Link>
            ) : (
              <div className={look}>{content}</div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

interface Name {
  id: string;
  name: string;
  color?: string | null;
}

interface Cell {
  /** From 0 to 1: how strong its color is. */
  share: number;
  text: string;
  /** need is for what people do not agree about. */
  tone?: "accent" | "need";
}

/** The color of a cell, and how much of it there can be at most: on more, no number can be read. */
const FILLS = {
  accent: { color: "var(--accent)", most: 55 },
  need: { color: "var(--need)", most: 72 },
};

/**
 * How often each row meets each column: what people said against what a model said, or how much
 * two people agree. Stronger is more. What a cell means stands next to the matrix. A finger reads a
 * cell with the first touch and opens it from there.
 */
export function Matrix({
  rows,
  columns,
  cell,
  rowTitle,
  columnTitle,
  onOpen,
  open = "See the tasks",
  describe,
  hint,
  label,
}: {
  rows: Name[];
  columns: Name[];
  /** null when the two never met. */
  cell: (row: number, column: number) => Cell | null;
  rowTitle?: string;
  columnTitle?: string;
  onOpen?: (row: number, column: number) => void;
  /** The button that opens a cell for people without a mouse. */
  open?: string;
  /** The sentence for the cell under the pointer. */
  describe: (row: number, column: number) => ReactNode;
  /** Stands there until somebody points at a cell. */
  hint?: ReactNode;
  label: string;
}) {
  const [active, setActive] = useState<[number, number] | null>(null);
  const touched = useRef(false);
  const coarse = useMedia("(pointer: coarse)");
  const fine = columns.length > 24 ? 22 : columns.length > 12 ? 30 : 42;
  const size = coarse ? Math.max(fine, 36) : fine;
  const [r, c] = active ?? [-1, -1];
  const Corner = rowTitle && columnTitle ? "th" : "td"; // a header without a word is no header
  return (
    <div className="flex flex-col">
      <div
        className="max-h-[36rem] overflow-auto pointer-coarse:max-h-[min(36rem,56dvh)] overscroll-x-contain"
        onPointerLeave={(e) => e.pointerType === "mouse" && setActive(null)}
      >
        <table aria-label={label} className="border-separate border-spacing-0.5 text-caption">
          <thead>
            <tr>
              <Corner className="sticky top-0 left-0 z-2 bg-canvas pr-2 pb-1 text-right align-bottom font-normal text-ink-3">
                {rowTitle && columnTitle && (
                  <>
                    {rowTitle} ↓<br />
                    {columnTitle} →
                  </>
                )}
              </Corner>
              {columns.map((column, j) => (
                <th
                  key={column.id}
                  scope="col"
                  className={cn(
                    "sticky top-0 z-1 h-28 bg-canvas pb-1 align-bottom font-normal",
                    j === c ? "text-ink" : "text-ink-2",
                  )}
                  style={{ width: size, minWidth: size }}
                >
                  <span className="mx-auto flex max-h-27 w-4 items-center gap-1.5 [writing-mode:vertical-rl] [transform:rotate(180deg)]">
                    {column.color && <Dot color={column.color} />}
                    <span className="min-h-0 truncate">{column.name}</span>
                  </span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, i) => (
              <tr key={row.id}>
                <th
                  scope="row"
                  className={cn(
                    "sticky left-0 z-1 max-w-44 bg-canvas pr-2 font-normal max-sm:max-w-28",
                    i === r ? "text-ink" : "text-ink-2",
                  )}
                >
                  <span className="flex items-center justify-end gap-1.5">
                    <span className="truncate">{row.name}</span>
                    {row.color && <Dot color={row.color} />}
                  </span>
                </th>
                {columns.map((column, j) => {
                  const found = cell(i, j);
                  const fill = FILLS[found?.tone ?? "accent"];
                  const look = cn(
                    "num block w-full rounded-[7px] text-ink text-micro",
                    i === r && j === c && "outline-2 outline-ink outline-offset-1",
                  );
                  const style = {
                    height: size,
                    // From just off the page to a strong color, in one hue.
                    background: found
                      ? `color-mix(in oklab, ${fill.color} ${Math.round(8 + found.share * (fill.most - 8))}%, var(--canvas))`
                      : undefined,
                  };
                  const text = size > 24 ? found?.text : undefined;
                  const point = () => setActive([i, j]);
                  return (
                    <td key={column.id} className="p-0 text-center">
                      {found && onOpen ? (
                        <button
                          type="button"
                          className={look}
                          style={style}
                          aria-label={`${row.name}, ${column.name}: ${found.text}`}
                          onPointerDown={(e) => {
                            touched.current = e.pointerType === "touch";
                          }}
                          onPointerEnter={(e) => e.pointerType === "mouse" && point()}
                          onFocus={() => !touched.current && point()}
                          onClick={() => (touched.current ? point() : onOpen(i, j))}
                        >
                          {text}
                        </button>
                      ) : (
                        <span
                          className={cn(look, "grid place-items-center", !found && "bg-hover/60")}
                          style={style}
                          onPointerEnter={point}
                        >
                          {text}
                        </span>
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div
        // Above the matrix for a finger: below, the hand and the bar of the phone would hide it.
        className="flex min-h-10 flex-wrap items-center gap-x-4 gap-y-2 text-ink-2 text-small pointer-fine:mt-3 pointer-coarse:order-first pointer-coarse:mb-3 pointer-coarse:min-h-24 pointer-coarse:content-start"
        aria-live="polite"
      >
        <p>{active ? describe(r, c) : hint}</p>
        {active && coarse && onOpen && cell(r, c) && (
          <Button size="xs" onClick={() => onOpen(r, c)}>
            {open}
          </Button>
        )}
      </div>
    </div>
  );
}

const Dot = ({ color }: { color: string }) => (
  <span aria-hidden className="size-2 shrink-0 rounded-[3px]" style={{ background: color }} />
);
