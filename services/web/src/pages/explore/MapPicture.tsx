/** A map as a picture on another page: how far the work is, where, and what people differ about. */
import { useMemo, useRef } from "react";
import { cn } from "@/lib/cn";
import { useIsDark } from "@/lib/theme";
import { MapCanvas } from "@/map/MapCanvas";
import { usePanels } from "@/shell/bar";
import { paletteOf } from "./colors";
import { hasWords, type Made, type Scope, useItemsAt, useLayer, useLooks, usePoints } from "./data";
import { namesOf, where } from "./slices";

const UNKNOWN = 255; // of points that have no task in the project

export function MapPicture({
  scope,
  made,
  by,
  className,
}: {
  scope: Scope;
  made: Made;
  /** What it is colored by. */
  by: string;
  className?: string;
}) {
  const isDark = useIsDark();
  const frame = useRef<HTMLDivElement>(null);
  const avoid = usePanels(frame);
  const points = usePoints(made).data;
  const items = useItemsAt(scope, made.id);
  const looks = useLooks(items);
  const layer = useLayer(scope, made.id, by, 30_000).data;
  const agreement = useLayer(
    scope,
    scope.kind === "project" ? made.id : undefined,
    "agreement",
  ).data;
  const count = points?.count ?? 0;
  const isReady = layer?.codes.length === count;
  const shown = useMemo(
    () => (isReady && layer ? where(count, (n) => layer.codes[n] !== UNKNOWN) : null),
    [isReady, layer, count],
  );
  const differ = useMemo(() => {
    const code = agreement?.values.findIndex((v) => v.value === "differ") ?? -1;
    if (!agreement || code < 0 || agreement.codes.length !== count) return null;
    return where(count, (n) => agreement.codes[n] === code);
  }, [agreement, count]);
  const names = useMemo(
    () => (points && shown ? namesOf(made.regions, points.regionOf, shown) : []),
    [made, points, shown],
  );
  const palette = useMemo(() => paletteOf(layer, isDark), [layer, isDark]);
  return (
    <div ref={frame} className={cn("bg-[var(--map)]", className)}>
      {points && layer && isReady && (
        <MapCanvas
          still
          className="animate-fade"
          points={points}
          codes={layer.codes}
          palette={palette}
          shown={shown}
          marked={differ}
          names={names}
          avoid={avoid}
          looks={looks}
          cards={hasWords(scope)}
          onNeedPictures={items.need}
        />
      )}
    </div>
  );
}
