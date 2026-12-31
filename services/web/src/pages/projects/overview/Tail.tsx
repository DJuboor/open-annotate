/** Every used class as one thin column, the most used first: how quickly a project runs out. */
import { type PointerEvent, useState } from "react";
import { cn } from "@/lib/cn";
import { count } from "@/lib/format";
import { ClassName } from "@/ui";
import { RARE, type Used } from "./labeled";

const HEIGHT = 132;

export function Tail({
  rows,
  many,
  className,
}: {
  /** Sorted, without those that were never used. */
  rows: Used[];
  /** What they are, such as classes. */
  many: string;
  className?: string;
}) {
  const [active, setActive] = useState<number | null>(null);
  const most = rows[0]!.count;
  // Powers of ten are equally far apart, or the first classes would leave nothing of the others.
  // One label is not nothing, so the scale starts a little below it.
  const START = Math.log10(0.6);
  const top = Math.log10(most) - START;
  const y = (n: number) => ((Math.log10(n) - START) / top) * HEIGHT;
  const powers = [1, 10, 100, 1000, 10_000, 100_000, 1_000_000].filter((n) => n <= most);
  const shown = active === null ? undefined : rows[active];
  const at = (e: PointerEvent) => {
    const box = e.currentTarget.getBoundingClientRect();
    const i = Math.floor(((e.clientX - box.left) / box.width) * rows.length);
    return Math.min(Math.max(i, 0), rows.length - 1);
  };
  return (
    <figure className={className}>
      <div className="flex gap-2">
        <div aria-hidden className="relative w-9 shrink-0" style={{ height: HEIGHT }}>
          {powers.map((n) => (
            <span
              key={n}
              className="num absolute right-0 translate-y-1/2 text-ink-3 text-micro"
              style={{ bottom: y(n) }}
            >
              {n >= 1000 ? `${count(n / 1000)}K` : n}
            </span>
          ))}
        </div>
        <div
          className="relative min-w-0 flex-1 touch-pan-y"
          style={{ height: HEIGHT }}
          onPointerMove={(e) => setActive(at(e))}
          onPointerDown={(e) => setActive(at(e))}
          onPointerLeave={(e) => e.pointerType === "mouse" && setActive(null)}
        >
          {powers.map((n) => (
            <span
              key={n}
              aria-hidden
              className={cn(
                "absolute inset-x-0 border-t",
                n === RARE ? "border-ink-3 border-dashed" : "border-line",
              )}
              style={{ bottom: y(n) }}
            />
          ))}
          <svg
            role="img"
            aria-label={`Labels of each of the ${count(rows.length)} used ${many}, from ${count(most)} for ${rows[0]!.name} down to ${count(rows.at(-1)!.count)}`}
            viewBox={`0 0 ${rows.length} ${HEIGHT}`}
            preserveAspectRatio="none"
            className="absolute inset-0 size-full"
          >
            {rows.map((r, i) => (
              <rect
                key={r.id}
                x={i + (rows.length > 150 ? 0 : 0.12)}
                y={HEIGHT - y(r.count)}
                width={rows.length > 150 ? 1 : 0.76}
                height={y(r.count)}
                fill={active === i ? "var(--ink)" : "var(--accent)"}
              />
            ))}
          </svg>
        </div>
      </div>
      <figcaption className="num mt-2 flex min-h-5 justify-between gap-3 pl-11 text-caption text-ink-3">
        {shown ? (
          <span className="inline-flex min-w-0 gap-1.5 text-ink">
            <ClassName name={shown.name} color={shown.color} />{" "}
            <span className="text-ink-3">{count(shown.count)}</span>
          </span>
        ) : (
          <>
            <span>Most used</span>
            <span>Rarest</span>
          </>
        )}
      </figcaption>
    </figure>
  );
}
