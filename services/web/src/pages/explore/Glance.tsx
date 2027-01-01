/** The item under the pointer, next to it. */
import type { RefObject } from "react";
import { cn } from "@/lib/cn";
import type { Spot } from "@/map/stage";
import { ISLAND } from "@/shell/bar";
import { ItemName, Skeleton, Swatch, Thumb } from "@/ui";
import { quoted } from "../datasets/words";
import { type MapItem, useKnown } from "./data";
import type { MapState } from "./state";

const WIDTH = 200;
const ROOM = 230; // pixels that it is high, about

export function Glance({
  map,
  n,
  at: { x, y, reach },
  frame,
}: {
  map: MapState;
  n: number;
  at: Spot;
  frame: RefObject<HTMLElement | null>;
}) {
  useKnown(map.items);
  const item = map.items.at(n);
  const { clientWidth = 0, clientHeight = 0 } = frame.current ?? {};
  // Beside the point, and not over the picture that it may be.
  const away = reach + 14;
  const left = x + away + WIDTH > clientWidth ? x - away - WIDTH : x + away;
  const top = Math.min(Math.max(8, y - 60), clientHeight - ROOM);
  if (item === null) return null;
  return (
    <div
      aria-hidden
      className={cn(ISLAND, "pointer-events-none absolute z-30 animate-fade p-1.5")}
      style={{ left, top, width: WIDTH }}
    >
      {item ? (
        <>
          {item.speech ? (
            <p className="line-clamp-2 px-1.5 pt-1 text-pretty">{quoted(item.speech)}</p>
          ) : (
            <Thumb item={item} className="aspect-4/3 w-full rounded-sm" />
          )}
          <ItemName name={item.key} className="mt-1.5 px-1.5 text-caption text-ink-3" />
          <Said item={item} className="px-1.5 pb-1" />
        </>
      ) : (
        <Skeleton className="aspect-4/3 w-full rounded-sm" />
      )}
    </div>
  );
}

/** What people said about an item, in a line or two. */
export function Said({ item, className }: { item: MapItem; className?: string }) {
  const said = item.task?.said ?? [];
  const final = said.filter((s) => s.is_final);
  const shown = (final.length ? final : said).slice(0, 3);
  if (!item.task) return null;
  return (
    <span className={cn("flex flex-wrap gap-x-3 gap-y-0.5 text-small", className)}>
      {shown.length ? (
        shown.map((s, i) => (
          <span key={i} className="inline-flex min-w-0 items-center gap-1.5">
            {s.color && <Swatch color={s.color} />}
            <span className="truncate">{s.text}</span>
            {!final.length && s.count > 1 && said.length > 1 && (
              <span className="num text-ink-3">{s.count}</span>
            )}
          </span>
        ))
      ) : (
        <span className="text-ink-3">Not labeled yet</span>
      )}
    </span>
  );
}
