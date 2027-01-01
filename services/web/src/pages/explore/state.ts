/** What a map shows right now: which points are there, their colors, and what somebody chose. */
import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { queries } from "@/api/client";
import { useAddress } from "@/lib/address";
import { useIsDark } from "@/lib/theme";
import { and, type Bits, bitsOf, countBits, has, toBase64 } from "@/map/bits";
import type { Crossed } from "@/map/find";
import type { MapHandle } from "@/map/MapCanvas";
import { toast, toastError } from "@/ui";
import { glow, paletteOf } from "./colors";
import {
  type Choice,
  type Colors,
  carried,
  colored as coloredAs,
  colorsOf,
  cross,
  onlyOne,
  pickedIn,
  seeds,
} from "./crossing";
import {
  type DatasetMapStatus,
  type Found,
  foundOf,
  type ItemFilter,
  type ItemsAt,
  type Layer,
  type LayerChoice,
  layerOf,
  layersOf,
  type Made,
  type MapItem,
  type MapStatus,
  type Points,
  pointsOf,
  readStatus,
  type Scope,
  type TaskFilter,
  useFound,
  useItemsAt,
  useLayer,
  useLayers,
  usePoints,
  type Way,
} from "./data";
import { fromLink, toLink } from "./link";
import {
  allGroups,
  everything,
  highestFirst,
  ODD,
  oddest,
  where,
  withoutValues,
  withValues,
} from "./slices";

export interface MapState {
  scope: Scope;
  status: MapStatus;
  made: Made;
  points: Points;
  items: ItemsAt;
  filter: TaskFilter | ItemFilter;
  /** How the items are compared, where that can be in several ways. */
  alike: Alike;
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
  /** How many more somebody has chosen on another map, which are not on this one. */
  elsewhere: number;
  /** What the photos are only of, after somebody has gone to those of what was chosen. */
  only: Bits | null;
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
  /** The item that is open, when it was opened on another map and is not on this one. */
  aside: MapItem | null;

  codes: Bits;
  palette: string[];
  map: RefObject<MapHandle | null>;
}

export interface Alike {
  ways: readonly Way[];
  /** The one that somebody has asked for. Its map may still be on its way. */
  way: Way | null;
  isComing?: boolean;
  choose: (way: Way) => void;
  /** Reads the map of a way before somebody opens it. */
  prepare?: (way: Way) => void;
}

const NONE: ReadonlySet<number> = new Set();
/** Coloring by answers says most about a project, then how far it is. */
const FIRST = ["answer:", "state", "class:", "region", ""];
/** Folders are the parts in which somebody keeps their data. */
const FIRST_OF_DATASET = ["folder", "region", ""];

/** What the points are colored by: what somebody asked for, if this map has it. */
const colorIn = (layers: LayerChoice[] | undefined, asked: string | null, kind: Scope["kind"]) =>
  layers?.find((l) => l.by === asked)?.by ??
  (kind === "project" ? FIRST : FIRST_OF_DATASET)
    .map((start) => layers?.find((l) => l.by.startsWith(start))?.by)
    .find(Boolean);

type Status = MapStatus | DatasetMapStatus;

/** The ways of a dataset, and the one that the address asks for, also while it has no map. */
export function useAlike(status: Status | undefined): Alike {
  const { one, set } = useAddress();
  const asked = one("alike");
  const { ways: all, way: now } = status ?? {};
  return useMemo(() => {
    const ways = all?.map(({ way }) => way) ?? [];
    return {
      ways,
      way: ways.find((way) => way === asked) ?? now ?? null,
      choose: (way) => set({ alike: way }, { push: true }),
    };
  }, [all, now, asked, set]);
}

/** What is asked of a map, whichever it is. */
interface Asked {
  color: string | null;
  filter: TaskFilter | ItemFilter;
  isFiltered: boolean;
  words: string | null;
  like: string | null;
}

/**
 * What to ask about the points. A map keeps the points of what was deleted, and in a project only
 * some of the items may have a task. Which ones are there is asked for without a filter too, unless
 * it is all of them.
 */
function wantedOf(status: Status | undefined, { filter, isFiltered, words, like }: Asked) {
  const placed = status && "placed" in status ? status.placed : null;
  const isAll = !isFiltered && !!status?.map && placed === status.map.count;
  const some = { filter: isAll ? null : filter };
  return {
    isAll,
    matching: isAll ? null : { filter },
    near: like ? { ...some, like } : words ? { ...some, q: words } : null,
  };
}

/** Reads everything that is shown of a map, so that it can take the place of another at once. */
async function read(scope: Scope, status: Status, asked: Asked): Promise<Layer | undefined> {
  const mapId = status.map!.id;
  const { matching, near } = wantedOf(status, asked);
  const colors = async () => {
    const layers = await queries.fetchQuery(layersOf(scope, mapId));
    const by = colorIn(layers, asked.color, scope.kind);
    const [layer] = await Promise.all([
      by ? queries.fetchQuery(layerOf(scope, mapId, by)) : undefined,
      layers.some((l) => l.by === "agreement") &&
        queries.fetchQuery(layerOf(scope, mapId, "agreement")),
    ]);
    return layer;
  };
  const [layer] = await Promise.all([
    colors(),
    queries.fetchQuery(pointsOf(status.map)),
    matching && queries.fetchQuery(foundOf(scope, mapId, matching)),
    // What is wrong with a search is said when the map is there.
    near && queries.fetchQuery(foundOf(scope, mapId, near)).catch(() => null),
  ]);
  return layer;
}

/** The map that is shown, and what it has taken over from the one before. */
interface Arrived {
  status?: Status;
  crossed?: Crossed;
  known?: MapItem[];
  colors?: Colors;
}

export function useMapState(
  scope: Scope,
  newest: Status | undefined,
  filter: TaskFilter | ItemFilter,
  isFiltered: boolean,
): MapState | null {
  const { one, set } = useAddress();
  const words = one("find");
  const like = one("like");
  const lowestFirst = one("order") === "lowest";
  const isDark = useIsDark();
  const asked: Asked = { color: one("color"), filter, isFiltered, words, like };

  // The map of another way takes the place of this one when everything about it is there. One that
  // was made again does so at once, and what was chosen on the old one is not known any more.
  const [arrived, setArrived] = useState<Arrived>({});
  const there = arrived.status;
  const comes =
    !!newest?.map &&
    !!there?.map &&
    newest.map.id !== there.map.id &&
    newest.dataset_id === there.dataset_id &&
    newest.way !== there.way;
  if (newest !== there && !comes && newest && (newest.map || !there?.map)) {
    const isSame = newest.map?.id === there?.map?.id;
    setArrived({ ...(isSame && arrived), status: newest });
  }
  const status = newest && there;
  const made = status?.map ?? null;
  const data = usePoints(made).data;
  const { crossed } = arrived;
  const points = useMemo(() => data && (crossed ? { ...data, crossed } : data), [data, crossed]);
  const items = useItemsAt(scope, made?.id, arrived.known);
  const map = useRef<MapHandle | null>(null);

  const layers = useLayers(scope, made?.id).data;
  const by = colorIn(layers, asked.color, scope.kind);
  const given = useLayer(scope, made?.id, by).data;
  const layer = useMemo(
    () => given && made && points && allGroups(given, made.regions, points.regionOf),
    [given, made, points],
  );
  const agreement = useLayer(
    scope,
    layers?.some((l) => l.by === "agreement") ? made?.id : undefined,
    "agreement",
  ).data;

  // All of these belong to one map, and say nothing about the points of another.
  const [singledOut, setSingledOut] = useState<{ of: string; values: ReadonlySet<number> }>();
  const colorsId = `${made?.id} ${by}`;
  const picked = singledOut?.of === colorsId ? singledOut.values : NONE;
  const setPicked = useCallback(
    (values: ReadonlySet<number>) => setSingledOut({ of: colorsId, values }),
    [colorsId],
  );
  const { isAll, matching: match, near: nearTo } = wantedOf(status, asked);
  const matching = useFound(scope, made?.id, match);
  const near = useFound(scope, made?.id, nearTo);
  const { error } = near;
  useEffect(() => {
    if (error) toastError(error);
  }, [error]);

  const [opening, setOpening] = useState<{ mapId: string; id: number } | null>(null);
  const groupId = opening && opening.mapId === made?.id ? opening.id : null;
  const mapId = made?.id;
  const setGroup = useCallback(
    (id: number | null) => setOpening(id === null || !mapId ? null : { mapId, id }),
    [mapId],
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: what a search finds may lie anywhere
  useEffect(() => setOpening(null), [words, like]);
  const [lit, setLit] = useState<{ mapId: string; bits: Bits } | null>(null);
  const bright = lit && lit.mapId === mapId ? lit.bits : null;
  const setBright = useCallback(
    (bits: Bits | null) => setLit(bits && mapId ? { mapId, bits } : null),
    [mapId],
  );
  const count = points?.count ?? 0;
  const [opened, setOpened] = useState<(Choice & { item?: MapItem | null }) | null>(null);
  const isOpen = !!opened && opened.mapId === mapId;
  const open = isOpen ? onlyOne(opened.chosen) : null;
  const aside = isOpen && open === null ? (opened.item ?? null) : null;
  // The panels change with what is chosen or open. The map stays where people look at it.
  const setOpen = useCallback(
    (n: number | null) => {
      map.current?.hold();
      setOpened(n === null || !mapId ? null : { mapId, chosen: bitsOf(count, [n]) });
    },
    [mapId, count],
  );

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
  const { area, setArea, elsewhere, choice, setChoice } = useArea(made, shown, map);
  const isOnly = !!one("only") && !!shown;
  const [kept, setKept] = useState<Choice | null>(null);
  const only = isOnly && kept?.mapId === mapId ? (kept?.chosen ?? null) : null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: what was chosen when somebody came
  useLayoutEffect(() => setKept(isOnly && area ? choice : null), [isOnly]);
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
  const { colors } = arrived;
  const colored = useMemo(() => {
    if (layer?.codes.length !== count) return;
    const own = colors ? coloredAs(layer, colors) : layer;
    return asks?.length && layer.by === "tag" ? withoutValues(own, asks) : own;
  }, [layer, count, asks, colors]);
  const plain = useMemo(() => new Uint8Array(count), [count]);
  const palette = useMemo(
    () => (search ? glow(isDark) : paletteOf(colored, isDark)),
    [search, colored, isDark],
  );
  const singled = useMemo(
    () => (picked.size && colored ? withValues(colored, picked, shown) : null),
    [picked, colored, shown],
  );

  const now = useRef({ asked, points, items, colored, picked, choice, kept, opened, open });
  now.current = { asked, points, items, colored, picked, choice, kept, opened, open };
  /** Reads the map of another way, with what goes along to it from this one. */
  const bring = useCallback(
    async (next: Status) => {
      const { asked, points: from, choice, kept, opened } = now.current;
      const made = next.map!;
      const bringOne = (one: Choice | null) =>
        one && one.mapId === from?.id ? carried(scope, made.id, one) : null;
      return Promise.all([
        read(scope, next, asked),
        from && cross(scope, from, made),
        bringOne(choice),
        bringOne(kept),
        bringOne(opened),
      ]);
    },
    [scope],
  );
  const next = comes ? newest : undefined;
  const nextId = next?.map?.id;
  // biome-ignore lint/correctness/useExhaustiveDependencies: once for each map that comes
  useEffect(() => {
    if (!next) return;
    let isWanted = true;
    const arrive = ([layer, crossed, choice, kept, one]: Awaited<ReturnType<typeof bring>>) => {
      if (!isWanted) return;
      const { items, colored, picked, opened, open } = now.current;
      // Groups have numbers on each map, which mean something else on the other.
      const isSame = !!colored && !!layer && colored.by === layer.by && layer.by !== "region";
      setArrived({
        status: next,
        crossed,
        known: crossed && seeds(items.all, crossed.origins),
        colors: isSame ? colorsOf(colored) : undefined,
      });
      if (isSame && picked.size)
        setSingledOut({
          of: `${next.map!.id} ${layer.by}`,
          values: pickedIn(colored, picked, layer),
        });
      setChoice(choice ?? { mapId: next.map!.id, chosen: null });
      setKept(kept);
      setOpened(one && { ...one, item: open === null ? opened?.item : items.at(open) });
    };
    bring(next).then(arrive, () => isWanted && setArrived({ status: next }));
    return () => {
      isWanted = false;
    };
  }, [nextId]);

  const chosen = useAlike(newest);
  const isComing = !!made && chosen.way !== status?.way;
  const datasetId = newest?.dataset_id;
  const alike = useMemo((): Alike => {
    return {
      ...chosen,
      isComing,
      prepare: (way) => {
        if (!datasetId) return;
        // What does not work now is asked for again, and told, when somebody opens it.
        void readStatus(scope, datasetId, way)
          .then(async (next) => {
            if (next?.map && next.map.id !== mapId) await bring(next);
          })
          .catch(() => {});
      },
    };
  }, [chosen, isComing, datasetId, scope, bring, mapId]);

  return useMemo(() => {
    if (!status || !made || !points || !shown) return null;
    return {
      scope,
      status,
      made,
      points,
      items,
      alike,
      filter,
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
      elsewhere,
      only,
      group,
      setGroup,
      bright: bright ?? group?.bits ?? singled,
      setBright,
      open: open !== null && open < count && has(shown, open) ? open : null,
      setOpen,
      aside,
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
    alike,
    filter,
    shown,
    isFiltered,
    differ,
    layers,
    colored,
    set,
    lowestFirst,
    picked,
    setPicked,
    search,
    area,
    setArea,
    elsewhere,
    only,
    group,
    setGroup,
    bright,
    setBright,
    singled,
    open,
    setOpen,
    aside,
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
  const [own, setOwn] = useState<Choice | null>(null);
  const isOwn = !!own && own.mapId === made?.id;
  const choice: Choice | null = isOwn ? own : linked;
  const { mapId, chosen } = choice ?? {};
  const area = useMemo(() => {
    if (!chosen || !shown || mapId !== made?.id) return null;
    const here = and(chosen, shown);
    return here.some((byte) => byte) ? here : null;
  }, [chosen, shown, mapId, made?.id]);

  const isKnown = !!made && !!shown;
  const next = useMemo(() => (made && area ? toLink(made.id, area) : null), [made, area]);
  const isOld = !!linked && linked.mapId !== made?.id && !isOwn;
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
  const from = choice?.from?.bits;
  const elsewhere = useMemo(
    () => (from ? countBits(from) - (chosen ? countBits(chosen) : 0) : 0),
    [from, chosen],
  );
  return { area, setArea, elsewhere, choice, setChoice: setOwn };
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
