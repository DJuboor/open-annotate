/** An area of the map that somebody chose: what is in it, and what can be done with all of it. */
import { Images, Tags } from "lucide-react";
import { type ReactNode, useEffect, useMemo } from "react";
import { cn } from "@/lib/cn";
import { count, percent, plural } from "@/lib/format";
import { useIsDark } from "@/lib/theme";
import { countBits, has, listBits } from "@/map/bits";
import { Button, Swatch } from "@/ui";
import { colorOf } from "./colors";
import { useKnown } from "./data";
import { PanelHead } from "./Panel";
import { Photos } from "./Photos";
import { countValues, NOTHING, withValues } from "./slices";
import type { MapState } from "./state";

const SHOWN = 12;
/** A recording takes a line of its own. */
const LINES = 5;
const ROWS = 6;

export function Chosen({
  map,
  say,
  onLabel,
  onPhotos,
  children,
}: {
  map: MapState;
  /** 3 → 3 images */
  say: (n: number) => string;
  /** Gives all of them the same answer. Left out where nobody may. */
  onLabel?: () => void;
  /** Shows them as a wall of photos. */
  onPhotos: () => void;
  /** What else can be done with them. */
  children?: ReactNode;
}) {
  const { items, setArea } = map;
  const area = map.area!;
  const total = useMemo(() => countBits(area), [area]);
  const most = map.scope.modality === "audio" ? LINES : SHOWN;
  const some = useMemo(() => spread(listBits(area), most), [area, most]);
  useKnown(items);
  useEffect(() => items.need(some), [items, some]);
  return (
    <>
      <PanelHead
        title={say(total)}
        note={
          <Button size="xs" variant="ghost" icon={Images} onClick={onPhotos}>
            See all
          </Button>
        }
        onClose={() => setArea(null)}
      />
      <div className="px-4 pb-4">
        <Mix map={map} />
        <Photos items={items} points={some} onOpen={map.setOpen} className="mt-3 grid-cols-4" />
        {map.elsewhere > 0 && (
          <p className="mt-2 text-ink-3 text-small">
            {plural(map.elsewhere, "other is", "others are")} not on this map.
          </p>
        )}
        <div className="mt-3 space-y-2">
          {onLabel && (
            <Button variant="primary" icon={Tags} className="w-full" onClick={onLabel}>
              Give them one answer
            </Button>
          )}
          <div className="flex flex-wrap gap-2 [&>button]:flex-1">{children}</div>
        </div>
      </div>
    </>
  );
}

/** So many of a list, evenly from all of it, so they show what is in it. */
export function spread(points: Uint32Array, most: number): number[] {
  if (points.length <= most) return [...points];
  return Array.from({ length: most }, (_, i) => points[Math.floor((i * points.length) / most)]!);
}

/** What the colors of the map say about an area: a bar, and its largest parts with their names. */
function Mix({ map: { layer, area, setArea } }: { map: MapState }) {
  const isDark = useIsDark();
  const parts = useMemo(() => {
    if (!layer?.values.length || !area) return [];
    return countValues(layer, area)
      .map((n, code) => ({ code, n }))
      .filter((p) => p.n)
      .sort((a, b) => b.n - a.n);
  }, [layer, area]);
  // Not the sum of the parts: with several tags an item is in several of them.
  const total = useMemo(
    () => layer?.codes.reduce((sum, code, n) => sum + +(code !== NOTHING && has(area!, n)), 0) ?? 0,
    [layer, area],
  );
  if (!layer || !area) return null;
  const all = countBits(area);
  if (parts.length < 2) {
    const only = parts[0];
    return only ? (
      <p className="flex items-center gap-2 text-ink-2 text-small">
        <Swatch color={colorOf(layer, only.code, isDark)} className="rounded-full" />
        {only.n < all ? `${count(only.n)} of ${count(all)}` : "All"} are{" "}
        {layer.values[only.code]!.name}
      </p>
    ) : null;
  }
  return (
    <>
      <span aria-hidden className="flex h-2 gap-0.5 overflow-hidden rounded-full">
        {parts.map(({ code, n }) => (
          <span
            key={code}
            className="min-w-0.5"
            style={{ width: `${(n / total) * 100}%`, background: colorOf(layer, code, isDark) }}
          />
        ))}
      </span>
      <ul className="-mx-2 mt-1.5">
        {parts.slice(0, ROWS).map(({ code, n }) => (
          <li key={code}>
            <button
              type="button"
              title="Take only these"
              onClick={() => setArea(withValues(layer, new Set([code]), area))}
              className={cn(
                "flex h-7.5 w-full items-center gap-2 rounded-sm px-2 text-left text-small hover:bg-hover pointer-coarse:h-10",
              )}
            >
              <Swatch color={colorOf(layer, code, isDark)} className="rounded-full" />
              <span className="min-w-0 flex-1 truncate">{layer.values[code]!.name}</span>
              <span className="num text-caption text-ink-3">{percent(n / total)}</span>
              <span className="num min-w-8 text-right text-caption text-ink-2">{count(n)}</span>
            </button>
          </li>
        ))}
        {parts.length > ROWS && (
          <li className="px-2 pt-0.5 text-caption text-ink-3">
            and {count(parts.length - ROWS)} others
          </li>
        )}
        {total < all && (
          <li className="px-2 pt-0.5 text-caption text-ink-3">{count(all - total)} have none</li>
        )}
      </ul>
    </>
  );
}
