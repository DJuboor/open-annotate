/** Parts for training, validation and tests, as one bar whose borders can be dragged. */
import { type KeyboardEvent, type PointerEvent, useRef } from "react";
import { cn } from "@/lib/cn";
import { moveBorder } from "./formats";

const LOOKS = ["bg-accent text-on-accent", "bg-accent/45 text-ink", "bg-accent/20 text-ink"];

export function SplitBar({
  parts,
  onChange,
}: {
  /** The shares add up to 100. got is what a part really holds, in words. */
  parts: { name: string; share: number; got?: string }[];
  onChange: (shares: Record<string, number>) => void;
}) {
  const bar = useRef<HTMLDivElement>(null);
  const shares = parts.map((p) => p.share);
  const borders = shares.slice(0, -1).map((_, i) => shares.slice(0, i + 1).reduce((a, b) => a + b));
  const move = (i: number, to: number) => {
    const moved = moveBorder(shares, i, to);
    onChange(Object.fromEntries(parts.map((p, n) => [p.name, moved[n]!])));
  };
  const drag = (event: PointerEvent, i: number) => {
    if (!event.currentTarget.hasPointerCapture(event.pointerId) || !bar.current) return;
    const { left, width } = bar.current.getBoundingClientRect();
    move(i, ((event.clientX - left) / width) * 100);
  };
  const onKeyDown = (event: KeyboardEvent, i: number) => {
    const by = {
      ArrowRight: 1,
      ArrowUp: 1,
      ArrowLeft: -1,
      ArrowDown: -1,
      PageUp: 10,
      PageDown: -10,
    }[event.key];
    if (!by) return;
    event.preventDefault();
    move(i, borders[i]! + by);
  };
  return (
    <div>
      <div ref={bar} className="relative h-12">
        <div className="flex h-full overflow-hidden rounded-md">
          {parts.map((p, i) => (
            <div
              key={p.name}
              className={cn("num flex min-w-0 items-center font-[620] text-small", LOOKS[i])}
              style={{ width: `${p.share}%` }}
            >
              {p.share >= 14 && <span className="px-4">{Math.round(p.share)}%</span>}
            </div>
          ))}
        </div>
        {borders.map((at, i) => (
          <div
            key={parts[i]!.name}
            role="slider"
            tabIndex={0}
            aria-label={`Border between ${parts[i]!.name} and ${parts[i + 1]!.name}`}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(at)}
            aria-valuetext={`${parts[i]!.name} ${Math.round(shares[i]!)}%, ${parts[i + 1]!.name} ${Math.round(shares[i + 1]!)}%`}
            onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
            onPointerMove={(e) => drag(e, i)}
            onKeyDown={(e) => onKeyDown(e, i)}
            className="group -translate-x-1/2 -inset-y-1 absolute grid w-7 cursor-ew-resize touch-none place-items-center outline-none pointer-coarse:w-10"
            style={{ left: `${at}%` }}
          >
            <span className="h-full w-2 rounded-full bg-canvas p-0.5 group-focus-visible:outline-2 group-focus-visible:outline-accent">
              <span className="block size-full rounded-full bg-ink transition-colors group-hover:bg-accent" />
            </span>
          </div>
        ))}
      </div>
      <ul className="mt-2.5 flex flex-wrap gap-x-6 gap-y-1 text-small">
        {parts.map((p, i) => (
          <li key={p.name} className="num flex items-center gap-2">
            <span aria-hidden className={cn("size-2.5 rounded-[4px]", LOOKS[i])} />
            <span className="font-[600]">{p.name}</span>
            <span className="text-ink-2">{p.got ?? `${Math.round(p.share * 10) / 10}%`}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
