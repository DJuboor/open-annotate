/** The points of a map as a wall of their items, in slices of what the map is colored by. */
import { ArrowDownWideNarrow, ArrowUpNarrowWide, Grid3x3, Square } from "lucide-react";
import {
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useAddress } from "@/lib/address";
import { count } from "@/lib/format";
import { useShortcuts } from "@/lib/shortcuts";
import { and, type Bits, countBits, has } from "@/map/bits";
import { Button, type Filter, type Modality, SelectionBar, Slider, Tooltip } from "@/ui";
import type { Steps } from "../datasets/Details";
import { fewestBeside, signalOf } from "../datasets/words";
import { type ItemsAt, type MapItem, useKnown } from "./data";
import { FindInput, OnlyWith } from "./FindInput";
import { Frame } from "./Frame";
import { By, nameOf } from "./Legend";
import { lookOf } from "./shape";
import { inSlices, NOTHING, sharedValues } from "./slices";
import type { MapState } from "./state";
import { Wall } from "./Wall";
import { Ways } from "./WaySwitch";
import { comparedOn, foundBy, similarBy } from "./ways";

const SIZES = { least: 72, most: 480 };
const KEPT = "oa-tile";
/** So few items need no headings between them, unless somebody groups them. */
const FEW = 30;

/**
 * How large the photos are. Until somebody chooses that, it follows from how many there are, and
 * after that it stays the same in all lists and on the next visit.
 */
export function usePhotoSize(kind: Modality | undefined) {
  const [size, setSize] = useState(() => {
    const kept = Number(localStorage.getItem(KEPT));
    return kept >= SIZES.least && kept <= SIZES.most ? kept : null;
  });
  const [shown, setShown] = useState(SIZES.least);
  const onWidth = useCallback((width: number) => setShown(Math.round(width)), []);
  const slider = lookOf(kind) === "photo" && (
    <div className="flex w-40 items-center gap-2.5 text-ink-3 max-sm:hidden">
      <Grid3x3 aria-hidden className="size-4 shrink-0" />
      <Slider
        aria-label="Size of the photos"
        min={SIZES.least}
        max={SIZES.most}
        step={4}
        value={Math.min(size ?? shown, SIZES.most)}
        onChange={(next) => {
          setSize(next);
          localStorage.setItem(KEPT, String(next));
        }}
      />
      <Square aria-hidden className="size-4 shrink-0" />
    </div>
  );
  return { size, slider, onWidth };
}

export function PhotosView({
  map: whole,
  kind,
  hasText,
  say,
  source,
  filters,
  buttons,
  note,
  open,
  onOpen,
  actions,
  details,
}: {
  map: MapState;
  /** The kind of data that most items are of. */
  kind: Modality | undefined;
  /** Whether some of the items can be found by words in them. */
  hasText: boolean;
  /** 3 → 3 images */
  say: (n: number) => string;
  /** Chooses the dataset, where there are several. */
  source?: ReactNode;
  filters: Filter[];
  buttons: ReactNode;
  /** News about the data, above the photos. */
  note?: ReactNode;
  /** The id of the item or task whose details are open. */
  open: string | null;
  onOpen: (item: MapItem) => void;
  /**
   * What can be done with the chosen ones, and the tags that all of them are under. Without it
   * nobody can choose any.
   */
  actions?: (area: Bits, onDone: () => void, grouped?: string[]) => ReactNode;
  /** The details of the open one. */
  details: (steps: Steps) => ReactNode;
}) {
  // Whoever comes from the map with an area sees that, and nothing else at first.
  const { area, setArea, layer, layers, lowestFirst, only } = whole;
  const { one, set } = useAddress();
  const map = useWithin(whole, only);
  const { shown, total, search } = map;
  const words = search?.words;
  const { ways } = whole.alike;
  const compared = search && ways.length > 1 ? comparedOn(whole.status.way, ways) : null;
  const how =
    compared && (words ? foundBy(compared, kind) : similarBy(whole.status.way ?? compared));
  const { size, slider, onWidth } = usePhotoSize(kind);
  const hasHeads = !!layer && !search && (total > FEW || !!one("color"));
  const chosen = useMemo(() => (area ? countBits(area) : 0), [area]);
  const { regionOf } = map.points;
  const { order, slices } = useMemo(() => {
    if (!search) return inSlices(hasHeads ? layer : undefined, regionOf, shown, lowestFirst);
    return { order: search.order, slices: [{ code: NOTHING, from: 0, to: search.order.length }] };
  }, [search, layer, hasHeads, regionOf, shown, lowestFirst]);
  const grouped = useMemo(
    () => (hasHeads && layer.by === "tag" && area ? sharedValues(layer, area) : undefined),
    [hasHeads, layer, area],
  );
  const amount = hasHeads && layer && !layer.values.length ? layer.by : null;
  const last = useRef(0);
  const at = usePlaceOf(open, order, map.items, last);
  const openAt = (item: MapItem, at: number) => {
    last.current = at;
    onOpen(item);
  };
  const beside = (by: number) => map.items.at(order[at + by] ?? -1) ?? undefined;
  const steps: Steps = {
    at,
    total: order.length,
    group: order.length > total ? slices.find((slice) => at < slice.to) : undefined,
    go: (by) => {
      const next = beside(by);
      if (next) openAt(next, at + by);
    },
    near: [idOf(beside(1)), idOf(beside(-1))],
  };
  const chips = [...filters];
  if (search?.like) {
    const value = exampleOf(map) ?? "one of them";
    chips.unshift({ id: "like", name: "Like", value, onClear: map.endSearch });
  }
  if (only) {
    const value = count(total);
    const onClear = () => set({ only: null });
    chips.unshift({ id: "only", name: "Chosen", value, onClear });
  }
  return (
    <Frame
      search={<FindInput className="max-sm:basis-full sm:w-80" />}
      filters={chips}
      buttons={buttons}
      hasDetails={!!open && map.scope.kind === "project"} // those of an item cover everything
    >
      {note}
      <div className="flex min-h-9 flex-wrap items-center gap-x-4 gap-y-1 pb-2 text-small">
        <p className="num min-w-0 truncate text-ink-2" aria-live="polite">
          {map.isFiltered ? matching(say(total), total) : say(total)}
          {search && `, ${firstOnes(search.found.named)} first`}
          {how && `, ${how[0]!.toLowerCase()}${how.slice(1)}`}
        </p>
        {words && hasText && <OnlyWith words={words} />}
        <span className="flex-1" />
        {slider}
        {source}
        <Ways alike={map.alike} kind={kind} />
        {amount && (
          <Direction
            by={amount}
            lowestFirst={lowestFirst}
            onTurn={() => set({ order: lowestFirst ? null : "lowest" })}
          />
        )}
        {!search && layer && (
          <By
            small
            label="Group by"
            layers={layers}
            by={hasHeads ? layer.by : ""}
            name={hasHeads ? nameOf(layer, layers) : "Nothing"}
            onChange={map.setBy}
          />
        )}
      </div>
      <Wall
        map={map}
        kind={kind}
        order={order}
        slices={slices}
        hasHeads={hasHeads}
        size={size}
        onWidth={onWidth}
        fewest={fewestBeside(kind)}
        hasTasks={map.scope.kind === "project"}
        open={at}
        onOpen={openAt}
        canChoose={!!actions}
      />
      {actions && (
        <SelectionBar
          selected={chosen}
          total={total}
          everything={chosen > 0 && chosen === total}
          onEverything={() => setArea(shown)}
          onClear={() => setArea(null)}
        >
          {area && actions(area, () => setArea(null), grouped)}
        </SelectionBar>
      )}
      {details(steps)}
    </Frame>
  );
}

/** What the result of a search begins with. */
const firstOnes = (named: number) =>
  named ? `the ${named === 1 ? "one" : count(named)} with this name` : "the most similar";

/** What an order by an amount begins with, and the way to begin at the other end. */
function Direction({
  by,
  lowestFirst,
  onTurn,
}: {
  by: string;
  lowestFirst: boolean;
  onTurn: () => void;
}) {
  const words = by.startsWith("signal:")
    ? signalOf(by.slice(7)).order
    : by === "oddness"
      ? ["Most ordinary", "Oddest"]
      : ["Lowest", "Highest"];
  const [now, other] = lowestFirst ? words : words.toReversed();
  useShortcuts([{ keys: "o", label: "Turn the order round", group: "Items", run: onTurn }]);
  return (
    <Tooltip content={`Show the ${other!.toLowerCase()} first`} keys="o">
      <Button
        size="sm"
        variant="ghost"
        icon={lowestFirst ? ArrowUpNarrowWide : ArrowDownWideNarrow}
        onClick={onTurn}
      >
        <span className="max-sm:sr-only">{now} first</span>
      </Button>
    </Tooltip>
  );
}

/** In a project a photo stands for a task. */
const idOf = (item: MapItem | null | undefined) => item?.task?.id ?? item?.id;

/** Where in an order the item or task is that is open, or -1. */
function usePlaceOf(
  open: string | null,
  order: Uint32Array,
  items: ItemsAt,
  /** Where it was opened, or seen last. */
  last: RefObject<number>,
): number {
  const known = useKnown(items);
  // biome-ignore lint/correctness/useExhaustiveDependencies: looked for again when more is known
  const at = useMemo(() => {
    if (!open) return -1;
    const isOpen = (i: number) => idOf(items.at(order[i] ?? -1)) === open;
    // Mostly it is where it was, or beside that.
    const near = [0, 1, -1].map((by) => last.current + by).find(isOpen);
    return near ?? order.findIndex((_, i) => isOpen(i));
  }, [open, order, items, known]);
  useEffect(() => {
    if (at >= 0) last.current = at;
  }, [at, last]);
  return at;
}

/** The same map with only some of its points. */
function useWithin(map: MapState, only: Bits | null): MapState {
  const { shown, search } = map;
  const part = useMemo(() => {
    if (!only) return null;
    const both = and(shown, only);
    const order = search?.order.filter((n) => has(both, n));
    return { shown: both, total: countBits(both), search: search && { ...search, order: order! } };
  }, [shown, search, only]);
  return part ? { ...map, ...part } : map;
}

/** The name of the item that others were compared with. It fits best, unless it is there twice. */
export const exampleOf = ({ search, items }: MapState): string | undefined =>
  search
    ? [...search.order.subarray(0, 5)].map(items.at).find((i) => i?.id === search.like)?.key
    : undefined;

/** 3 images match, 1 image matches */
export const matching = (words: string, n: number): string =>
  `${words} ${n === 1 ? "matches" : "match"}`;
