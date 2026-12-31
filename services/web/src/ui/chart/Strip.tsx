/** Many things on one line, each at its value: at one glance how far apart they are and who is last. */
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { linear, withRoom } from "./scale";
import { swarm } from "./swarm";

export interface StripPoint {
  id: string;
  name: string;
  value: number;
  color?: string | null;
  /** From so few numbers that it says little. It is drawn as a ring. */
  isFaint?: boolean;
  /** What to say about it besides its name and value. */
  note?: string;
}

const SIZE = 15;
const REACH = 56; // how far points go up and down from the line
const SIDE = 14;

export function Strip({
  points,
  domain,
  ticks,
  format,
  onSelect,
  label,
  className,
}: {
  /** The most important first: they get their names where not all fit. */
  points: StripPoint[];
  domain: [number, number];
  ticks: number[];
  format: (value: number) => string;
  onSelect?: (id: string) => void;
  /** Names the chart for screen readers. */
  label: string;
  className?: string;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState(0);
  const [active, setActive] = useState<string | null>(null);
  useLayoutEffect(() => {
    if (!box.current) return;
    const watch = new ResizeObserver(([entry]) => setSize(entry?.contentRect.width ?? 0));
    watch.observe(box.current);
    return () => watch.disconnect();
  }, []);
  const [low, high] = domain;
  const width = Math.max(size - 2 * SIDE, 0);
  const x = linear([low, high], [0, width]);
  const placed = useMemo(() => {
    const to = linear([low, high], [0, width]);
    return swarm(
      points.map((p) => ({ x: to(p.value), name: p.name })),
      { width, size: SIZE, reach: REACH },
    );
  }, [points, low, high, width]);
  const above = Math.max(...placed.flatMap((p) => [-p.y, -(p.name?.y ?? 0)]), 0) + 26;
  const below = Math.max(...placed.flatMap((p) => [p.y, p.name?.y ?? 0]), 0) + 20;
  const shown = points.find((p) => p.id === active);
  return (
    <div ref={box} className={className} style={{ minHeight: above + below + 24 }}>
      {width > 0 && (
        <>
          <ul
            aria-label={label}
            className="relative"
            style={{ height: above + below, marginInline: SIDE }}
          >
            <li aria-hidden className="absolute inset-x-0 h-px bg-line-2" style={{ top: above }} />
            {points.map((p, i) => {
              const at = placed[i]!;
              const isActive = p.id === active;
              return (
                <li key={p.id}>
                  <button
                    type="button"
                    disabled={!onSelect}
                    aria-label={`${p.name}: ${format(p.value)}${p.note ? `, ${p.note}` : ""}`}
                    onPointerEnter={() => setActive(p.id)}
                    onPointerLeave={(e) => e.pointerType === "mouse" && setActive(null)}
                    onFocus={() => setActive(p.id)}
                    onBlur={() => setActive(null)}
                    onClick={() => onSelect?.(p.id)}
                    className={cn(
                      "-translate-x-1/2 -translate-y-1/2 absolute grid place-items-center rounded-full disabled:cursor-default",
                      // A finger is wider than a point, but may not reach the next one.
                      "after:absolute after:-inset-1 pointer-coarse:after:-inset-1.5",
                      isActive && "z-1",
                    )}
                    style={{ left: at.x, top: above + at.y, width: SIZE, height: SIZE }}
                  >
                    <span
                      className={cn(
                        "size-full rounded-full border-2 transition-[scale,opacity]",
                        isActive && "scale-130",
                        active && !isActive && "opacity-55",
                      )}
                      style={{
                        borderColor: p.isFaint ? (p.color ?? "var(--ink-3)") : "var(--canvas)",
                        background: p.isFaint ? "var(--canvas)" : (p.color ?? "var(--ink-3)"),
                      }}
                    />
                  </button>
                  {at.name && (
                    <span
                      aria-hidden
                      className={cn(
                        "-translate-y-1/2 pointer-events-none absolute whitespace-nowrap text-caption transition-colors",
                        isActive ? "text-ink" : "text-ink-2",
                        active && !isActive && "text-ink-4",
                      )}
                      style={{ left: at.name.x, top: above + at.name.y }}
                    >
                      {p.name}
                    </span>
                  )}
                </li>
              );
            })}
            {shown && <Tip point={shown} at={x(shown.value)} width={width} format={format} />}
          </ul>
          <div aria-hidden className="relative h-6" style={{ marginInline: SIDE }}>
            {withRoom(
              ticks.map((at) => ({ at, name: format(at) })),
              x,
            ).map(({ at: t }) => (
              <span
                key={t}
                className="num -translate-x-1/2 absolute top-1 text-ink-3 text-micro before:absolute before:-top-1 before:left-1/2 before:h-1 before:w-px before:bg-line-2"
                style={{ left: x(t) }}
              >
                {format(t)}
              </span>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

function Tip({
  point,
  at,
  width,
  format,
}: {
  point: StripPoint;
  at: number;
  width: number;
  format: (value: number) => string;
}) {
  return (
    <li
      role="status"
      className="-translate-y-full pointer-events-none absolute -top-1 z-10 whitespace-nowrap rounded-sm bg-raised px-3 py-2 text-caption shadow-pop"
      style={
        at > width / 2 ? { right: Math.max(width - at - 40, 0) } : { left: Math.max(at - 40, 0) }
      }
    >
      <strong className="num font-[640]">{format(point.value)}</strong>{" "}
      <span className="text-ink-2">{point.name}</span>
      {point.note && <p className="text-ink-3">{point.note}</p>}
    </li>
  );
}
