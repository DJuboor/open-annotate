/**
 * Items as a wall of photos, of recordings or of texts, one color after the other, and those that
 * are alike next to each other. It draws only what is in sight, so a million of them scroll like
 * twenty.
 */
import { useVirtualizer } from "@tanstack/react-virtual";
import { Check } from "lucide-react";
import {
  type MouseEvent,
  memo,
  type PointerEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { cn } from "@/lib/cn";
import { clock, count, plural } from "@/lib/format";
import { useShortcuts } from "@/lib/shortcuts";
import { useIsDark } from "@/lib/theme";
import { type Bits, bitsOf, has, or } from "@/map/bits";
import { type Modality, Skeleton, Swatch, Thumb, useSoundKey } from "@/ui";
import { nameOf } from "../datasets/words";
import { SaidOf, Sound, Words } from "./Card";
import { colorOf } from "./colors";
import { type MapItem, useKnown } from "./data";
import { HEAD, Rows } from "./rows";
import { lookOf, ratioOf, type Shape, shapeOf } from "./shape";
import { NOTHING, type Slice } from "./slices";
import type { MapState } from "./state";

const GAP = { photo: 4, sound: 12, text: 12 };
/** How high a card of text is until it is drawn. */
const TEXT = 210;
/** From so many photos the shape of most of them is known. */
const SOME = 24;

/** What a wall has to know: a map, or a list of tasks that are on none. */
export type OnWall = Pick<
  MapState,
  "items" | "shown" | "area" | "setArea" | "layer" | "lowestFirst"
> & {
  points: { count: number };
  search: Pick<NonNullable<MapState["search"]>, "words" | "like"> | null;
};

export function Wall({
  map,
  kind,
  order,
  total = order.length,
  slices,
  hasHeads,
  size,
  onWidth,
  fewest,
  hasTasks,
  onEnd,
  open,
  onOpen,
  canChoose,
}: {
  map: OnWall;
  /** The kind of data that most items are of. */
  kind: Modality | undefined;
  /** The points one after the other, and which of them belong together. */
  order: Uint32Array;
  /** How many there will be when all are loaded. How large the photos are follows from it. */
  total?: number;
  slices: Slice[];
  /** Names stand above the slices. */
  hasHeads: boolean;
  /** About how wide somebody wants a photo to be, in pixels. Without it that follows from how many there are. */
  size: number | null;
  /** Says how wide the photos have become. */
  onWidth?: (width: number) => void;
  /** How many photos stand beside each other at least, however narrow the screen is. */
  fewest: number;
  /** The items stand for tasks, so what people said is on them. */
  hasTasks: boolean;
  /** The end is near, and there may be more. */
  onEnd?: () => void;
  /** Where the open one is in the order, or -1. It stays in sight. */
  open: number;
  /** It says at which place too, as an item with several tags is at several. */
  onOpen: (item: MapItem, at: number) => void;
  canChoose: boolean;
}) {
  const { layer, points, shown, items, search, area, setArea } = map;
  const known = useKnown(items);
  const isDark = useIsDark();

  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [offset, setOffset] = useState(0);
  const [room, setRoom] = useState(0);
  useLayoutEffect(() => {
    const element = box.current!;
    const measure = () => {
      const page = pageOf(element);
      const top =
        element.getBoundingClientRect().top - page.getBoundingClientRect().top + page.scrollTop;
      setWidth(element.clientWidth);
      setOffset(top);
      setRoom(page.clientHeight - top);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    if (element.previousElementSibling) observer.observe(element.previousElementSibling);
    return () => observer.disconnect();
  }, []);
  const look = lookOf(kind);
  const gap = GAP[look];
  // biome-ignore lint/correctness/useExhaustiveDependencies: looked at again when more is known
  const ratio = useMemo(
    () => ratioOf([...order.subarray(0, SOME)].flatMap((n) => items.at(n) ?? [])),
    [order, items, Math.min(known, SOME)],
  );
  const shape = useMemo(
    () => shapeOf({ look, count: total, width, room, gap, ratio, size, fewest, hasTasks }),
    [look, total, width, room, gap, ratio, size, fewest, hasTasks],
  );
  const { columns, height } = shape;
  useEffect(() => {
    if (width) onWidth?.(shape.width);
  }, [width, shape.width, onWidth]);

  const rows = useMemo(
    () => new Rows(slices, columns, (height ?? TEXT) + gap, hasHeads),
    [slices, columns, height, gap, hasHeads],
  );
  // With other columns a row has another height, and what is known of a row is kept by its key.
  // Another function here means looking at all rows again, so it stays the same while they do.
  const keyOf = useCallback(
    (i: number) => (rows.at(i).isHead ? `head ${i}` : `${columns} ${i}`),
    [rows, columns],
  );
  const virtual = useVirtualizer({
    count: rows.count,
    getScrollElement: () => box.current && pageOf(box.current),
    estimateSize: (i) => (rows.at(i).isHead ? HEAD : rows.height),
    overscan: 3,
    getItemKey: keyOf,
    scrollMargin: offset,
    scrollPaddingStart: HEAD,
    scrollPaddingEnd: HEAD,
  });

  // The one that the keys are at. It is the open one, and stays there when that is closed.
  const sorted = [layer?.by, search?.words, search?.like, map.lowestFirst].join();
  const placeAt = (at: number) => ({ at, n: order[at], slices, sorted });
  const placeRef = useRef(placeAt);
  placeRef.current = placeAt;
  const [current, setCurrent] = useState(() => placeAt(open));
  if (open >= 0 && open !== current.at) setCurrent(placeAt(open));
  else if (current.slices !== slices) {
    // Where a photo has left the list, the one after it takes its place.
    const isThere = order[current.at] === current.n;
    const there = isThere ? current.at : order.indexOf(current.n ?? -1);
    const stays = current.sorted === sorted && current.at >= 0;
    const at = stays ? (there < 0 ? Math.min(current.at, order.length - 1) : there) : -1;
    setCurrent(placeAt(open < 0 ? at : open));
  }
  const active = current.at;

  // When the wall gets wider or the pictures larger, it stays where it is on the screen. When it
  // is out of sight, the first one that somebody sees does.
  const before = useRef(rows);
  useLayoutEffect(() => {
    const old = before.current;
    if (old === rows) return;
    before.current = rows;
    if (height !== null) virtual.measure();
    if (old.slices !== rows.slices || !rows.count) return;
    const page = pageOf(box.current!);
    const top = (virtual.scrollOffset ?? 0) - offset;
    if (top <= 0) return;
    const y = old.topOf(active);
    const isInSight = active >= 0 && y >= top && y < top + page.clientHeight;
    const at = isInSight ? active : old.firstBelow(top);
    if (height === null) return virtual.scrollToIndex(rows.rowOf(at), { align: "start" });
    page.scrollTop = offset + top + rows.topOf(at) - old.topOf(at);
  }, [rows, virtual, offset, active, height]);
  useLayoutEffect(() => {
    if (active >= 0) virtual.scrollToIndex(before.current.rowOf(active)); // if it is out of sight
  }, [active, virtual]);

  const drawn = virtual.getVirtualItems();
  const isAtEnd = (drawn.at(-1)?.index ?? 0) >= rows.count - 4;
  // biome-ignore lint/correctness/useExhaustiveDependencies: once more when more has arrived
  useEffect(() => {
    if (isAtEnd) onEnd?.();
  }, [isAtEnd, rows.count, onEnd]);
  useEffect(() => {
    items.need(
      drawn.flatMap(({ index }) => {
        const row = rows.at(index);
        return row.isHead ? [] : [...order.subarray(row.from, row.to)];
      }),
    );
  }, [drawn, items, order, rows]);

  // Choosing: a click on the ring, or on the picture once something is chosen. Shift takes a run.
  const anchor = useRef<number | null>(null);
  const choose = (at: number, isRun: boolean) => {
    const from = isRun ? (anchor.current ?? at) : at;
    anchor.current = at;
    const run = order.subarray(Math.min(from, at), Math.max(from, at) + 1);
    if (isRun)
      return setArea(area ? or(area, bitsOf(points.count, run)) : bitsOf(points.count, run));
    const n = order[at]!;
    const next = area ? area.slice() : bitsOf(points.count);
    next[n >> 3]! ^= 1 << (n & 7);
    setArea(next.some((byte) => byte) ? (next as Bits) : null);
  };
  const chooses = canChoose && !!area;
  const play = useCallback((at: number) => setCurrent(placeRef.current(at)), []);

  const go = (to: number) => {
    const at = Math.min(Math.max(to, 0), order.length - 1);
    const item = items.at(order[at] ?? -1);
    if (open < 0) setCurrent(placeAt(at));
    else if (item) onOpen(item, at);
    // Enter would open the one that was clicked before.
    const focused = document.activeElement as HTMLElement | null;
    if (box.current!.contains(focused)) focused!.blur();
  };
  const here = active < 0 ? null : items.at(order[active]!);
  useSoundKey(here?.sound_url ? here : null, { enabled: look === "sound" });
  const group = "Items";
  useShortcuts([
    { keys: "arrowright", label: "Next item", group, repeat: true, run: () => go(active + 1) },
    { keys: "arrowleft", label: "Previous item", group, repeat: true, run: () => go(active - 1) },
    { keys: "arrowdown", repeat: true, run: () => go(active < 0 ? 0 : rows.beside(active, 1)) },
    { keys: "arrowup", repeat: true, run: () => go(active < 0 ? 0 : rows.beside(active, -1)) },
    {
      keys: "enter",
      label: "Show details",
      group,
      when: (e) => active >= 0 && !(e.target as Element).closest("button, a"),
      run: () => {
        const item = items.at(order[active]!);
        if (item) onOpen(item, active);
      },
    },
    ...(canChoose
      ? [
          {
            keys: "x",
            label: "Select or leave out",
            group,
            when: () => active >= 0,
            run: () => choose(active, false),
          },
          { keys: "mod+a", label: "Select all", group, run: () => setArea(shown) },
        ]
      : []),
  ]);
  return (
    <div
      ref={box}
      className="relative select-none"
      style={{ height: virtual.getTotalSize() }}
      data-chooses={chooses || undefined}
    >
      {width > 0 &&
        drawn.map((v) => {
          const row = rows.at(v.index);
          return (
            <div
              key={v.key}
              data-index={v.index}
              ref={height === null && !row.isHead ? virtual.measureElement : undefined}
              className="absolute inset-x-0 top-0 flex"
              style={{
                height: row.isHead || height !== null ? v.size : undefined,
                gap,
                paddingBottom: row.isHead ? 0 : gap,
                transform: `translateY(${v.start - offset}px)`,
              }}
            >
              {row.isHead ? (
                <Head
                  slice={row.slice}
                  layer={layer!}
                  color={
                    row.slice.code === NOTHING ? null : colorOf(layer!, row.slice.code, isDark)
                  }
                />
              ) : (
                Array.from(order.subarray(row.from, row.to), (n, i) => (
                  <Tile
                    key={n}
                    at={row.from + i}
                    item={items.at(n)}
                    shape={shape}
                    isChosen={!!area && has(area, n)}
                    isCurrent={row.from + i === active}
                    labels={
                      hasHeads && layer?.by === "objects"
                        ? items.at(n)?.task?.annotation_count
                        : undefined
                    }
                    chooses={chooses}
                    onOpen={onOpen}
                    onChoose={canChoose ? choose : undefined}
                    onPlay={play}
                  />
                ))
              )}
            </div>
          );
        })}
    </div>
  );
}

const pageOf = (element: HTMLElement) => element.closest<HTMLElement>("[data-scroll]")!;

function Head({
  slice,
  layer,
  color,
}: {
  slice: Slice;
  layer: NonNullable<MapState["layer"]>;
  color: string | null;
}) {
  const { values, others = "Nothing yet" } = layer;
  const name = values[slice.code]?.name ?? (values.length ? others : layer.name);
  return (
    <h2 className="flex w-full items-end gap-2.5 pb-2.5 font-[640] text-heading">
      {color && <Swatch color={color} className="mb-1.5 size-3 rounded-full" />}
      <span title={name} className="truncate">
        {name}
      </span>
      <span className="num font-normal text-ink-3 text-small">{count(slice.to - slice.from)}</span>
    </h2>
  );
}

const Tile = memo(function Tile({
  at,
  item,
  shape,
  isChosen,
  isCurrent,
  labels,
  chooses,
  onOpen,
  onChoose,
  onPlay,
}: {
  at: number;
  item: MapItem | null | undefined;
  shape: Shape;
  isChosen: boolean;
  /** The keys are at this one. */
  isCurrent: boolean;
  /** How many labels it has, where the photos are in that order. */
  labels: number | undefined;
  chooses: boolean;
  onOpen: (item: MapItem, at: number) => void;
  onChoose?: (at: number, isRun: boolean) => void;
  /** Its sound was played, so it is the one that the keys are at. */
  onPlay: (at: number) => void;
}): ReactNode {
  const press = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const held = useRef(false);
  const { width, height, picture } = shape;
  if (item === null) return <span style={{ width }} className="rounded-xs bg-pressed" />;
  if (!item) {
    return (
      <span style={{ width, height: picture || height || TEXT }}>
        <Skeleton className="h-full rounded-xs" />
      </span>
    );
  }
  const click = (e: MouseEvent) => {
    if (held.current) {
      held.current = false; // the finger has chosen it already
      return;
    }
    if (onChoose && (chooses || e.shiftKey || e.metaKey || e.ctrlKey)) onChoose(at, e.shiftKey);
    else onOpen(item, at);
  };
  const button = {
    type: "button",
    title: item.key,
    "aria-label": item.key,
    "aria-pressed": chooses ? isChosen : undefined,
    onClick: click,
    // Holding a finger on an item starts choosing.
    onPointerDown: (e: PointerEvent) => {
      if (e.pointerType !== "touch" || !onChoose) return;
      press.current = setTimeout(() => {
        held.current = true;
        onChoose(at, false);
      }, 450);
    },
    onPointerUp: () => clearTimeout(press.current),
    onPointerCancel: () => clearTimeout(press.current),
  } as const;
  // Among photos the few texts of the same data are small pictures too.
  const isPhoto = shape.look === "photo" || lookOf(item.modality) === "photo";
  const needs = !!item.task?.needs_decision;
  const choose = onChoose && (
    <button
      type="button"
      aria-label={isChosen ? `Leave out ${item.key}` : `Choose ${item.key}`}
      onClick={(e) => onChoose(at, e.shiftKey)}
      className={cn(
        "absolute top-1.5 z-1 grid size-6 place-items-center rounded-full transition-opacity focus-visible:opacity-100",
        isPhoto ? "left-1.5" : "right-1.5", // where words do not begin
        isChosen
          ? "bg-accent text-on-accent"
          : "bg-raised/85 text-transparent shadow-pop group-hover:opacity-100 pointer-coarse:hidden",
        !isChosen && !chooses && "opacity-0",
      )}
    >
      <Check className="size-3.5" strokeWidth={2.75} aria-hidden />
    </button>
  );
  if (!isPhoto) {
    return (
      <span
        className={cn(
          "group relative block shrink-0 rounded-md bg-surface shadow-card transition-colors has-[>button:first-child:hover]:bg-raised",
          needs && "outline-2 outline-need -outline-offset-2",
          isChosen && "bg-accent-soft has-[>button:first-child:hover]:bg-accent-soft",
          isCurrent && "outline-3 outline-accent outline-offset-1",
        )}
        style={{ width }}
      >
        <button
          {...button}
          className="absolute inset-0 rounded-[inherit] [-webkit-touch-callout:none]"
        />
        <span className="pointer-events-none block h-full [&_[data-sound]]:pointer-events-auto">
          {item.modality === "audio" ? (
            <Sound item={item} height={picture} onPlay={() => onPlay(at)} />
          ) : (
            <Words item={item} />
          )}
        </span>
        {choose}
      </span>
    );
  }
  return (
    <span className="group relative block shrink-0" style={{ width }}>
      <span
        className={cn(
          "relative block overflow-hidden rounded-xs",
          // White pages on a white page need an edge.
          item.modality === "document" &&
            "after:pointer-events-none after:absolute after:inset-0 after:rounded-[inherit] after:inset-ring after:inset-ring-line-2",
          isCurrent && "outline-3 outline-accent outline-offset-1",
        )}
        style={{ height: picture || width * 0.75 }}
      >
        <button {...button} className="block size-full [-webkit-touch-callout:none]">
          <Thumb
            item={item}
            className={cn(
              "size-full rounded-none transition-[scale,border-radius]",
              isChosen && "scale-86 rounded-sm",
            )}
          />
        </button>
        {needs && (
          <span
            title="Somebody has to decide about this one"
            className="pointer-events-none absolute inset-0 rounded-[inherit] border-3 border-need"
          />
        )}
        {labels !== undefined && (
          <span className="num pointer-events-none absolute bottom-1.5 left-1.5 rounded-xs bg-black/65 px-1 text-micro text-white">
            {plural(labels, "label")}
          </span>
        )}
        {item.duration_ms != null && (
          <span className="num pointer-events-none absolute right-1.5 bottom-1.5 rounded-xs bg-black/65 px-1 text-micro text-white">
            {clock(item.duration_ms, 0)}
          </span>
        )}
        {choose}
      </span>
      {height !== null && height > picture && (
        <span className="block px-0.5 pt-1">
          <span className="block h-6 truncate font-[560] text-small leading-6">{nameOf(item)}</span>
          {item.task && (
            <span className="flex h-6 items-center">
              <SaidOf task={item.task} className="w-full" />
            </span>
          )}
        </span>
      )}
    </span>
  );
});
