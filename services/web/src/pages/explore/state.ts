/** What a map shows right now: which points are there, their colors, and what somebody chose. */
import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAddress } from "@/lib/address";
import { useIsDark } from "@/lib/theme";
import { and, type Bits, bitsOf, countBits, has, toBase64 } from "@/map/bits";
import type { MapHandle } from "@/map/MapCanvas";
import { toast } from "@/ui";
import { glow, paletteOf } from "./colors";
import {
  type DatasetMapStatus,
  type Found,
  type ItemFilter,
  type ItemsAt,
  type Layer,
  type LayerChoice,
  type Made,
  type MapStatus,
  type Points,
  type Scope,
  type TaskFilter,
  useFound,
  useItemsAt,
  useLayer,
  useLayers,
  usePoints,
} from "./data";
import { fromLink, toLink } from "./link";
import { everything, highestFirst, ODD, oddest, where, withoutValues, withValues } from "./slices";

export interface MapState {
  scope: Scope;
  status: MapStatus;
  made: Made;
  points: Points;
  items: ItemsAt;
  /** The points that are there: those of the project that match the filter. */
  shown: Bits;
  total: number;
  isFiltered: boolean;
  /** Where people gave different answers and nobody has decided. */
  differ: Bits | null;

  layers: LayerChoice[];
  layer: Layer | undefined;
  setBy: (by: string) => void;
  /** Photos in the order of an amount begin with the lowest one. */
  lowestFirst: boolean;
  /** The values that somebody singled out in the legend. */
  picked: ReadonlySet<number>;
  setPicked: (values: ReadonlySet<number>) => void;

  /** What was looked for, the points in the order in which they fit, and how well each does. */
  search: { words: string | null; like: string | null; order: Uint32Array; found: Found } | null;
  /** Looks for items that are like this one. */
  setLike: (itemId: string) => void;
  endSearch: () => void;

  /**
   * The part of the map that somebody chose to do something with. Only what is shown can be in it,
   * and as long as it is small it is in the address too.
   */
  area: Bits | null;
  setArea: (bits: Bits | null) => void;
  /**
   * The group of similar items that somebody opened, and its points. It stays open while they draw
   * around some of it and do something with those.
   */
  group: { id: number; bits: Bits } | null;
  setGroup: (id: number | null) => void;
  /** Points that a panel is about. All others step back. */
  bright: Bits | null;
  setBright: (bits: Bits | null) => void;
  /** The point whose item is open. */
  open: number | null;
  setOpen: (n: number | null) => void;

  codes: Bits;
  palette: string[];
  map: RefObject<MapHandle | null>;
}

const NONE: ReadonlySet<number> = new Set();
/** Coloring by answers says most about a project, then how far it is. */
const FIRST = ["answer:", "state", "class:", "region", ""];
/** Folders are the parts in which somebody keeps their data. */
const FIRST_OF_DATASET = ["folder", "region", ""];

export function useMapState(
  scope: Scope,
  status: MapStatus | DatasetMapStatus | undefined,
  filter: TaskFilter | ItemFilter,
  isFiltered: boolean,
): MapState | null {
  const { one, set } = useAddress();
  const words = one("find");
  const like = one("like");
  const lowestFirst = one("order") === "lowest";
  const isDark = useIsDark();
  const made = status?.map ?? null;
  const points = usePoints(made).data;
  const items = useItemsAt(scope, made?.id);
  const map = useRef<MapHandle | null>(null);

  const layers = useLayers(scope, made?.id).data;
  const asked = one("color");
  const by =
    layers?.find((l) => l.by === asked)?.by ??
    (scope.kind === "project" ? FIRST : FIRST_OF_DATASET)
      .map((start) => layers?.find((l) => l.by.startsWith(start))?.by)
      .find(Boolean);
  const layer = useLayer(scope, made?.id, by).data;
  const agreement = useLayer(
    scope,
    layers?.some((l) => l.by === "agreement") ? made?.id : undefined,
    "agreement",
  ).data;

  const [picked, setPicked] = useState(NONE);
  // A map keeps the points of what was deleted, and in a project only some of the items may have a
  // task. Which ones are there is asked for without a filter too, unless it is all of them.
  const placed = status && "placed" in status ? status.placed : null;
  const isAll = !isFiltered && !!made && placed === made.count;
  const matching = useFound(scope, made?.id, isAll ? null : { filter });
  const near = useFound(
    scope,
    made?.id,
    like || words ? { filter: isAll ? null : filter, ...(like ? { like } : { q: words }) } : null,
  );

  const [groupId, setGroup] = useState<number | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: what a search finds may lie anywhere
  useEffect(() => setGroup(null), [words, like, made?.id]);
  const [bright, setBright] = useState<Bits | null>(null);
  const [open, setOpenOnly] = useState<number | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: another map has other points
  useEffect(() => {
    setBright(null);
    setOpenOnly(null);
  }, [made?.id]);
  // The panels change with what is chosen or open. The map stays where people look at it.
  const setOpen = useCallback((n: number | null) => {
    map.current?.hold();
    setOpenOnly(n);
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: other colors have other values
  useEffect(() => setPicked(NONE), [by, made?.id]);

  const count = points?.count ?? 0;
  const known = useMemo(
    () => (!points ? null : isAll ? everything(points.count) : (matching.data?.bits ?? null)),
    [points, isAll, matching.data],
  );
  // Somebody has just deleted something. The map stays until it is known which points are left.
  const last = useRef<{ of: Points; bits: Bits } | null>(null);
  useEffect(() => {
    if (points && known) last.current = { of: points, bits: known };
  }, [points, known]);
  const before = isFiltered ? null : last.current;
  const shown = known ?? (before?.of === points ? (before?.bits ?? null) : null);
  const [area, setArea] = useArea(made, shown, map);
  const group = useMemo(() => {
    if (groupId === null || !points || !shown) return null;
    const bits = groupIn(points, shown, groupId);
    return bits.some((byte) => byte) ? { id: groupId, bits } : null;
  }, [groupId, points, shown]);
  const differ = useMemo(() => {
    const code = agreement?.values.findIndex((v) => v.value === "differ") ?? -1;
    if (!agreement || code < 0 || agreement.codes.length !== count) return null;
    return where(count, (n) => agreement.codes[n] === code);
  }, [agreement, count]);
  const closeness = near.data?.closeness;
  const search = useMemo(() => {
    if (!closeness || !shown || (!words && !like)) return null;
    return { words, like, order: highestFirst(closeness, shown), found: near.data! };
  }, [closeness, shown, words, like, near.data]);

  // Everything that is shown has the tags that the filter asks for, so they tell nothing apart.
  const asks = "tags" in filter && by === "tag" ? filter.tags : undefined;
  const colored = useMemo(() => {
    if (layer?.codes.length !== count) return;
    return asks?.length && layer.by === "tag" ? withoutValues(layer, asks) : layer;
  }, [layer, count, asks]);
  const plain = useMemo(() => new Uint8Array(count), [count]);
  const palette = useMemo(
    () => (search ? glow(isDark) : paletteOf(colored, isDark)),
    [search, colored, isDark],
  );
  const singled = useMemo(
    () => (picked.size && colored ? withValues(colored, picked, shown) : null),
    [picked, colored, shown],
  );

  return useMemo(() => {
    if (!status || !made || !points || !shown) return null;
    return {
      scope,
      status,
      made,
      points,
      items,
      shown,
      total: countBits(shown),
      isFiltered,
      differ: differ && and(differ, shown),
      layers: layers ?? [],
      layer: colored,
      setBy: (by: string) => set({ color: by, order: null }),
      lowestFirst,
      picked,
      setPicked,
      search,
      setLike: (itemId: string) => {
        setOpen(null);
        set({ like: itemId, find: null });
      },
      endSearch: () => set({ find: null, like: null }),
      area,
      setArea,
      group,
      setGroup,
      bright: bright ?? group?.bits ?? singled,
      setBright,
      open: open !== null && open < count && has(shown, open) ? open : null,
      setOpen,
      codes: search ? search.found.closeness! : (colored?.codes ?? plain),
      palette,
      map,
    };
  }, [
    scope,
    status,
    made,
    points,
    items,
    shown,
    isFiltered,
    differ,
    layers,
    colored,
    set,
    lowestFirst,
    picked,
    search,
    area,
    setArea,
    group,
    bright,
    singled,
    open,
    setOpen,
    count,
    plain,
    palette,
  ]);
}

const MADE_AGAIN =
  "The map was made again, so what was chosen on the old one is not known any more. Here is everything.";

/** What is chosen on a map: what somebody chose here, or before that what the address says. */
function useArea(made: Made | null, shown: Bits | null, map: RefObject<MapHandle | null>) {
  const { one, set } = useAddress();
  const link = one("chosen");
  const linked = useMemo(() => (made && link ? fromLink(link, made.count) : null), [made, link]);
  const [own, setOwn] = useState<{ mapId: string; chosen: Bits | null } | null>(null);
  const { mapId, chosen } = (own?.mapId === made?.id ? own : linked) ?? {};
  const area = useMemo(() => {
    if (!chosen || !shown || mapId !== made?.id) return null;
    const here = and(chosen, shown);
    return here.some((byte) => byte) ? here : null;
  }, [chosen, shown, mapId, made?.id]);

  const isKnown = !!made && !!shown;
  const next = useMemo(() => (made && area ? toLink(made.id, area) : null), [made, area]);
  const isOld = !!linked && linked.mapId !== made?.id;
  useEffect(() => {
    if (!isKnown || next === link) return;
    // A moment later, as people choose one photo after the other.
    const timer = setTimeout(() => {
      if (isOld) toast(MADE_AGAIN);
      set({ chosen: next, ...(!next && { only: null }) });
    }, 300);
    return () => clearTimeout(timer);
  }, [isKnown, next, link, isOld, set]);

  const setArea = useCallback(
    (chosen: Bits | null) => {
      map.current?.hold();
      if (made) setOwn({ mapId: made.id, chosen });
    },
    [made, map],
  );
  return [area, setArea] as const;
}

/** The points of a group that are shown. */
export function groupIn(points: Points, shown: Bits, id: number): Bits {
  const { count, regionOf, oddness } = points;
  if (id === ODD) return bitsOf(count, oddest(oddness, shown, countBits(shown)));
  return where(count, (n) => regionOf[n] === id && has(shown, n));
}

/** The filter that matches an area of a map. */
export const inArea = ({ made }: MapState, area: Bits) => ({
  points: { map_id: made.id, bits: toBase64(area) },
});
