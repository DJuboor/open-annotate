/**
 * The frame of every chart with axes. It draws the grid, the names and what the pointer or the
 * arrow keys point at; the marks inside come from the chart that uses it.
 *
 * Series share one hue, because the other colors belong to classes. One series is the point and
 * strong, others are its context and quiet. More than two are better off as small charts side by
 * side.
 */
import { ChartColumn, Table2 } from "lucide-react";
import {
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { cn } from "@/lib/cn";
import { IconButton } from "../button";
import { Info } from "../info";
import { linear, nearest, withRoom } from "./scale";

/** What is known about one position: values first, because people look for the number. */
export interface Readout {
  title: string;
  rows: { name: string; value: string; mark?: ReactNode }[];
}

export interface Scales {
  x: (value: number) => number;
  y: (value: number) => number;
  width: number;
  height: number;
  /** The position the pointer is at. */
  active: number | null;
}

/** A chart with its title, its legend, and the same numbers as a table. */
export function Chart({
  title,
  about,
  note,
  legend,
  table,
  children,
  className,
}: {
  title: string;
  /** Explains the title to whoever points at the sign after it. */
  about?: ReactNode;
  note?: ReactNode;
  /** Only for two series or more. */
  legend?: { name: string; mark: ReactNode }[];
  table: { head: string[]; body: (string | number | null)[][] };
  children: ReactNode;
  className?: string;
}) {
  const [asTable, setAsTable] = useState(false);
  return (
    <figure className={cn("min-w-0", className)}>
      <figcaption className="mb-3 flex flex-wrap items-start gap-x-3 gap-y-1">
        <div className="min-w-60 flex-1">
          <div className="flex items-center gap-1.5">
            <h2 className="font-[640] text-heading">{title}</h2>
            <Info>{about}</Info>
          </div>
          {note && <p className="mt-0.5 text-ink-3 text-small">{note}</p>}
        </div>
        {legend && !asTable && (
          <ul className="flex flex-wrap items-center gap-x-4 gap-y-1 pt-0.5 text-caption text-ink-2">
            {legend.map((l) => (
              <li key={l.name} className="flex items-center gap-1.5">
                {l.mark}
                {l.name}
              </li>
            ))}
          </ul>
        )}
        <IconButton
          icon={asTable ? ChartColumn : Table2}
          label={asTable ? "Show the chart" : "Show as a table"}
          size="xs"
          className="-mt-1 ml-auto"
          onClick={() => setAsTable(!asTable)}
        />
      </figcaption>
      {asTable ? <Figures {...table} caption={title} /> : children}
    </figure>
  );
}

function Figures({
  head,
  body,
  caption,
}: {
  head: string[];
  body: (string | number | null)[][];
  caption: string;
}) {
  return (
    // biome-ignore lint/a11y/noNoninteractiveTabindex: Safari scrolls with the keyboard only what has the focus
    <div tabIndex={0} className="max-h-80 overflow-auto rounded-md bg-surface shadow-card">
      <table className="w-full text-small">
        <caption className="sr-only">{caption}</caption>
        <thead className="sticky top-0 bg-surface text-caption text-ink-3">
          <tr>
            {head.map((h, i) => (
              <th
                key={h}
                scope="col"
                className={cn("px-4 py-2 font-[540]", i ? "text-right" : "text-left")}
              >
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-line">
          {body.map((row, i) => (
            <tr key={i}>
              {row.map((cell, j) => (
                <td
                  key={j}
                  className={cn("px-4 py-2", j ? "num text-right" : "[overflow-wrap:anywhere]")}
                >
                  {cell ?? "–"}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const TOP = 10;
const RIGHT = 18; // half of the last name on the axis
const BOTTOM = 22;

export function Plot({
  label,
  height = 200,
  x,
  y,
  positions,
  readout,
  children,
  overlay,
  className,
}: {
  /** What a screen reader says about the chart. */
  label: string;
  height?: number;
  x: { domain: [number, number]; ticks: { at: number; name: string }[]; title?: string };
  y: { domain: [number, number]; ticks: number[]; format: (value: number) => string };
  /** Where the pointer stops, from left to right. */
  positions: number[];
  readout: (index: number) => Readout;
  /** Draws the marks. */
  children: (scales: Scales) => ReactNode;
  /** HTML on top of the marks, such as a handle to drag. */
  overlay?: (scales: Scales) => ReactNode;
  className?: string;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState(0);
  const [active, setActive] = useState<number | null>(null);
  useLayoutEffect(() => {
    const element = box.current;
    if (!element) return;
    const watch = new ResizeObserver(([entry]) => setSize(entry?.contentRect.width ?? 0));
    watch.observe(element);
    return () => watch.disconnect();
  }, []);
  // What a finger pointed at stays until it touches something else.
  useEffect(() => {
    if (active === null) return;
    const leave = (event: Event) => !box.current?.contains(event.target as Node) && setActive(null);
    document.addEventListener("pointerdown", leave);
    return () => document.removeEventListener("pointerdown", leave);
  }, [active]);

  const names = y.ticks.map(y.format);
  const left = Math.ceil(Math.max(...names.map((n) => n.length)) * 7.5) + 10;
  const width = Math.max(size - left - RIGHT, 0);
  const inner = height - TOP - BOTTOM;
  const scales: Scales = {
    x: linear(x.domain, [0, width]),
    y: linear(y.domain, [inner, 0]),
    width,
    height: inner,
    active,
  };
  const point = (event: PointerEvent) => {
    const at = event.clientX - event.currentTarget.getBoundingClientRect().left - left;
    const [low, high] = x.domain;
    if (positions.length) setActive(nearest(positions, low + (at / width) * (high - low)));
  };
  const onKeyDown = (event: KeyboardEvent) => {
    const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
    if (!step || !positions.length) return;
    event.preventDefault();
    const from = active ?? (step > 0 ? -1 : positions.length);
    setActive(Math.min(Math.max(from + step, 0), positions.length - 1));
  };
  const shown = active !== null && positions[active] !== undefined ? readout(active) : null;
  const at = active === null ? 0 : left + scales.x(positions[active] ?? 0);

  return (
    <div ref={box} className={cn("relative", className)} style={{ height }}>
      {width > 0 && (
        <svg
          role="img"
          aria-label={label}
          // biome-ignore lint/a11y/noNoninteractiveTabindex: the arrow keys read the values one by one
          tabIndex={0}
          width={size}
          height={height}
          onPointerDown={point}
          onPointerMove={point}
          onPointerLeave={(e) => e.pointerType === "mouse" && setActive(null)}
          onBlur={() => setActive(null)}
          onKeyDown={onKeyDown}
          className="block touch-pan-y rounded-xs"
        >
          <g transform={`translate(${left} ${TOP})`}>
            {y.ticks.map((t, i) => (
              <g key={t}>
                <line x2={width} y1={scales.y(t)} y2={scales.y(t)} className="stroke-line" />
                <text
                  x={-8}
                  y={scales.y(t)}
                  dy="0.32em"
                  textAnchor="end"
                  className="num fill-ink-3 text-micro"
                >
                  {names[i]}
                </text>
              </g>
            ))}
            {withRoom(x.ticks, scales.x).map((t) => (
              <text
                key={t.at}
                x={scales.x(t.at)}
                y={inner + 16}
                textAnchor="middle"
                className="num fill-ink-3 text-micro"
              >
                {t.name}
              </text>
            ))}
            {children(scales)}
          </g>
        </svg>
      )}
      {width > 0 && overlay && (
        <div className="absolute" style={{ left, top: TOP, width, height: inner }}>
          {overlay(scales)}
        </div>
      )}
      {shown && (
        <div
          role="status"
          className="pointer-events-none absolute top-1 z-10 max-w-64 whitespace-nowrap rounded-sm bg-raised px-3 py-2 text-caption shadow-pop"
          style={at > size / 2 ? { right: size - at + 12 } : { left: at + 12 }}
        >
          <p className="text-ink-3">{shown.title}</p>
          {shown.rows.map((r) => (
            <p key={r.name} className="flex items-center gap-1.5">
              {r.mark}
              <strong className="num font-[640]">{r.value}</strong>
              <span className="truncate text-ink-2">{r.name}</span>
            </p>
          ))}
        </div>
      )}
    </div>
  );
}

/** The thin line at the position that the pointer is at. */
export function Crosshair({ x, height }: { x: number; height: number }) {
  return <line x1={x} x2={x} y2={height} className="stroke-line-2" />;
}
