/** How values are spread, and choosing a part of them by dragging over it. */
import { type PointerEvent, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { count } from "@/lib/format";
import { linear } from "./scale";

export interface Bin {
  from: number;
  to: number;
  count: number;
}

/** Small enough for a sidebar. Dragging chooses a range, a click on the chosen part clears it. */
export function Histogram({
  bins,
  label,
  format = String,
  range,
  onRange,
  height = 44,
  className,
}: {
  bins: Bin[];
  label: string;
  format?: (value: number) => string;
  range?: [number, number] | null;
  onRange?: (range: [number, number] | null) => void;
  height?: number;
  className?: string;
}) {
  const box = useRef<HTMLDivElement>(null);
  const start = useRef<number | null>(null);
  const [drag, setDrag] = useState<[number, number] | null>(null);
  const [active, setActive] = useState<number | null>(null);
  const first = bins[0];
  const last = bins.at(-1);
  if (!first || !last) return null;
  const domain: [number, number] = [first.from, last.to];
  const share = linear(domain, [0, 100]);
  const most = Math.max(...bins.map((b) => b.count), 1);
  const chosen = drag ?? range ?? null;
  const isIn = (b: Bin) => !chosen || (b.to > chosen[0] && b.from < chosen[1]);
  const hovered = active === null ? undefined : bins[active];
  const named =
    hovered ??
    (chosen && {
      from: chosen[0],
      to: chosen[1],
      count: bins.filter(isIn).reduce((sum, b) => sum + b.count, 0),
    });

  const at = (event: PointerEvent): number => {
    const r = box.current!.getBoundingClientRect();
    return Math.min(Math.max((event.clientX - r.left) / r.width, 0), 1);
  };
  const valueAt = (position: number) => domain[0] + position * (domain[1] - domain[0]);
  /** Ranges start and end where bins do, so what is counted is what is chosen. */
  const snap = (a: number, b: number): [number, number] => {
    const [low, high] = a < b ? [a, b] : [b, a];
    const from = bins.findLast((x) => x.from <= low) ?? first;
    const to = bins.find((x) => x.to >= high) ?? last;
    return [from.from, to.to];
  };

  return (
    <div className={className}>
      <div
        ref={box}
        role="img"
        aria-label={`${label}, from ${format(domain[0])} to ${format(domain[1])}`}
        className={cn("relative touch-none select-none", onRange && "cursor-ew-resize")}
        style={{ height }}
        onPointerDown={(e) => {
          if (!onRange || e.button !== 0) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          start.current = valueAt(at(e));
        }}
        onPointerMove={(e) => {
          const value = valueAt(at(e));
          setActive(bins.findIndex((b) => value >= b.from && value <= b.to));
          if (start.current !== null) setDrag(snap(start.current, value));
        }}
        onPointerUp={() => {
          if (start.current !== null) {
            const value = start.current;
            const isClear = !drag && range && value >= range[0] && value <= range[1];
            onRange?.(isClear ? null : (drag ?? snap(value, value)));
          }
          start.current = null;
          setDrag(null);
        }}
        onPointerCancel={() => {
          start.current = null;
          setDrag(null);
        }}
        onPointerLeave={() => setActive(null)}
      >
        {chosen && (
          <div
            className="absolute inset-y-0 rounded-[7px] bg-accent-soft"
            style={{ left: `${share(chosen[0])}%`, right: `${100 - share(chosen[1])}%` }}
          />
        )}
        {bins.map((b, i) => (
          <div
            key={b.from}
            className={cn(
              "absolute bottom-0 rounded-t-[3px] transition-colors",
              !isIn(b) ? "bg-line-2" : chosen ? "bg-accent" : i === active ? "bg-ink" : "bg-ink-3",
            )}
            style={{
              left: `calc(${share(b.from)}% + 0.5px)`,
              width: `calc(${share(b.to) - share(b.from)}% - 1px)`,
              height: b.count ? `max(2px, ${(b.count / most) * 100}%)` : 0,
            }}
          />
        ))}
        <div className="absolute inset-x-0 bottom-0 h-px bg-line-2" />
      </div>
      <p className="num mt-1 flex justify-between gap-2 text-ink-3 text-micro">
        {named ? (
          <>
            <span className={cn(!hovered && "text-accent-ink")}>
              {format(named.from)} to {format(named.to)}
            </span>
            <span>{count(named.count)}</span>
          </>
        ) : (
          <>
            <span>{format(domain[0])}</span>
            <span>{format(domain[1])}</span>
          </>
        )}
      </p>
    </div>
  );
}
