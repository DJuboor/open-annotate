/**
 * Items as pictures or as rows. It draws only what is on screen, wherever that is in the list, so
 * the scrollbar of two hundred thousand items works like that of twenty.
 */
import { useVirtualizer } from "@tanstack/react-virtual";
import { Check, CircleAlert } from "lucide-react";
import {
  type MouseEvent,
  memo,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { cn } from "@/lib/cn";
import { clock, plural } from "@/lib/format";
import { PHONE, useMedia } from "@/lib/media";
import { ItemName, type Modality, PlayButton, Skeleton, Spinner, Thumb, useSoundKey } from "@/ui";
import { Sound, Words } from "../explore/Card";
import { lookOf, ratioOf, type Shape, shapeOf } from "../explore/shape";
import type { Items } from "./data";
import { GAP, scrollerOf, useFrame } from "./frame";
import { fewestBeside, type Item, isNamed, nameOf, quoted } from "./words";

export interface Field {
  id: string;
  header: string;
  width: string;
  align?: "right";
  cell: (item: Item) => ReactNode;
}

const ROW = { desk: 48, phone: 52 };
/** Cards of text are equally high here, so that a frame can be drawn around them. */
const TEXT = 220;
/** From so many photos the shape of most of them is known. */
const SOME = 24;

export interface GridProps {
  items: Items;
  /** As rows, not as cards. */
  isList: boolean;
  /** The kind that most items are of. */
  kind: Modality | undefined;
  /** About how wide somebody wants a photo to be. */
  size: number | null;
  /** Says how wide the photos have become. */
  onWidth: (width: number) => void;
  /** The columns of rows, after the name. */
  fields: Field[];
  isChosen: (id: string) => boolean;
  /** Something is selected, so a click selects instead of opening. */
  choosing: boolean;
  open: string | null;
  onOpen: (index: number, item: Item) => void;
  onPick: (index: number, item: Item, range: boolean) => void;
  /** Its sound was played, so the keys are at it. */
  onPlay: (index: number) => void;
  /** Somebody drew a frame around these parts of the list. */
  onFrame: (spans: [number, number][], add: boolean, done: boolean) => void;
  /** Where the keyboard is. The list scrolls there when it changes. */
  active: number | null;
  canChoose: boolean;
  onColumns: (columns: number) => void;
}

export function Grid(props: GridProps) {
  const { items, isList, kind, size, onWidth, fields, onColumns, active, onOpen } = props;
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [offset, setOffset] = useState(0);
  const [room, setRoom] = useState(0);
  useLayoutEffect(() => {
    const element = box.current!;
    const measure = () => {
      const page = scrollerOf(element);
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

  const isPhone = useMedia(PHONE);
  const look = lookOf(kind);
  const { total, at } = items;
  const shape = useMemo(() => {
    const first = Array.from({ length: Math.min(total, SOME) }, (_, i) => at(i));
    const ratio = ratioOf(first.filter((item) => !!item));
    const fewest = fewestBeside(kind);
    const page = { width, room, gap: GAP, fewest, hasTasks: false };
    return shapeOf({ look, count: total, ratio, size, ...page });
  }, [look, kind, total, at, size, width, room]);
  useEffect(() => {
    if (width && !isList) onWidth(shape.width);
  }, [width, isList, shape.width, onWidth]);
  const columns = isList ? 1 : shape.columns;
  const tile = isList ? width : shape.width;
  const height = isList ? ROW[isPhone ? "phone" : "desk"] : (shape.height ?? TEXT) + GAP;
  const virtual = useVirtualizer({
    count: Math.ceil(items.total / columns),
    getScrollElement: () => box.current && scrollerOf(box.current),
    estimateSize: () => height,
    overscan: isList ? 10 : 3,
    scrollMargin: offset,
  });

  // What was at the top stays there when tiles change their size or the details open.
  const top = useRef(0);
  const sizes = `${columns}:${height}`;
  const lastSizes = useRef(sizes);
  useLayoutEffect(() => {
    if (lastSizes.current === sizes) return;
    lastSizes.current = sizes;
    virtual.measure();
    const page = scrollerOf(box.current!);
    if (page.scrollTop > offset) {
      page.scrollTop = offset + Math.floor(top.current / columns) * height;
    }
  }, [sizes, virtual, columns, height, offset]);

  const rows = virtual.getVirtualItems();
  const from = (rows[0]?.index ?? 0) * columns;
  const to = ((rows.at(-1)?.index ?? 0) + 1) * columns - 1;
  const { onRange } = items;
  useEffect(() => onRange(from, to), [from, to, onRange]);
  useEffect(() => onColumns(columns), [columns, onColumns]);
  useEffect(() => {
    const page = scrollerOf(box.current!);
    const remember = () => {
      top.current = Math.max(0, Math.floor((page.scrollTop - offset) / height)) * columns;
    };
    page.addEventListener("scroll", remember, { passive: true });
    return () => page.removeEventListener("scroll", remember);
  }, [offset, height, columns]);
  useEffect(() => {
    if (active === null || !width) return;
    const page = scrollerOf(box.current!);
    const at = offset + Math.floor(active / columns) * height;
    const head = 104; // the search field and the column names stay on top of the list
    if (at < page.scrollTop + head) page.scrollTop = at - head;
    else if (at + height > page.scrollTop + page.clientHeight) {
      page.scrollTop = at + height - page.clientHeight + GAP;
    }
  }, [active, columns, height, offset, width]);

  const { frame, ...drawing } = useFrame({ ...props, box, columns, tile, height });
  const tracks = isPhone
    ? "minmax(0,1fr) 1.75rem"
    : `1.75rem minmax(14rem,3fr) ${fields.map((f) => f.width).join(" ")}`;
  const Tile = isList ? Row : look === "photo" ? Picture : Card;
  const here = active === null ? undefined : at(active);
  useSoundKey(here?.sound_url ? here : null, { enabled: look === "sound" });

  // The margins of the page belong to it, so that a frame can start next to the first picture.
  return (
    <div className="-mx-4 px-4" {...drawing}>
      {isList && !isPhone && (
        <div
          className="sticky top-28 z-10 lg:top-17 grid h-8 items-center gap-4 border-b bg-canvas px-2 font-medium text-caption text-ink-3"
          style={{ gridTemplateColumns: tracks }}
        >
          <span />
          <span>Name</span>
          {fields.map((f) => (
            <span key={f.id} className={cn("truncate", f.align === "right" && "text-right")}>
              {f.header}
            </span>
          ))}
        </div>
      )}
      <div
        ref={box}
        role="grid"
        aria-label="Items"
        aria-rowcount={Math.ceil(items.total / columns)}
        aria-multiselectable={props.canChoose}
        className="relative select-none"
        style={{ height: virtual.getTotalSize() }}
      >
        {width > 0 &&
          rows.map((row) => (
            <div
              key={row.key}
              role="row"
              aria-rowindex={row.index + 1}
              className="absolute inset-x-0 top-0 flex"
              style={{ gap: GAP, height, transform: `translateY(${row.start - offset}px)` }}
            >
              {Array.from({ length: columns }, (_, c) => {
                const index = row.index * columns + c;
                if (index >= items.total) return null;
                const item = items.at(index);
                if (!item) {
                  return !isList ? (
                    <div key={c} style={{ width: tile, height: shape.picture || height - GAP }}>
                      <div className="size-full rounded-sm bg-pressed" />
                    </div>
                  ) : (
                    <div key={c} className="flex w-full items-center gap-4 border-b px-2">
                      <Skeleton className="ml-8 h-3 w-1/3" />
                    </div>
                  );
                }
                return (
                  <Tile
                    key={c}
                    index={index}
                    item={item}
                    shape={shape}
                    chosen={props.isChosen(item.id)}
                    open={props.open === item.id}
                    choosing={props.choosing}
                    canChoose={props.canChoose}
                    tracks={tracks}
                    isPhone={isPhone}
                    fields={fields}
                    onOpen={onOpen}
                    onPick={props.onPick}
                    onPlay={props.onPlay}
                  />
                );
              })}
            </div>
          ))}
        {frame && (
          <div
            className="pointer-events-none absolute z-5 rounded-xs border border-accent bg-accent/15"
            style={{
              left: Math.min(frame[0], frame[2]),
              top: Math.min(frame[1], frame[3]),
              width: Math.abs(frame[2] - frame[0]),
              height: Math.abs(frame[3] - frame[1]),
            }}
          />
        )}
      </div>
    </div>
  );
}

interface TileProps {
  index: number;
  item: Item;
  shape: Shape;
  chosen: boolean;
  open: boolean;
  choosing: boolean;
  canChoose: boolean;
  tracks: string;
  isPhone: boolean;
  fields: Field[];
  onOpen: GridProps["onOpen"];
  onPick: GridProps["onPick"];
  onPlay: GridProps["onPlay"];
}

/** A click opens; with Shift or Cmd, or while something is selected, it selects. */
function clicked(event: MouseEvent, p: TileProps): void {
  const adds = event.metaKey || event.ctrlKey || p.choosing;
  if (p.canChoose && (event.shiftKey || adds)) p.onPick(p.index, p.item, event.shiftKey);
  else p.onOpen(p.index, p.item);
}

function Tick(p: TileProps & { className?: string }) {
  if (!p.canChoose) return <span />;
  return (
    <button
      type="button"
      tabIndex={-1}
      aria-label={p.chosen ? "Take out of the selection" : "Select"}
      onClick={(e) => {
        e.stopPropagation();
        p.onPick(p.index, p.item, e.shiftKey);
      }}
      className={cn("grid size-7 place-items-center", p.className)}
    >
      <span
        className={cn(
          "grid size-4 place-items-center rounded-xs border",
          p.chosen ? "border-accent bg-accent text-on-accent" : "border-ink-4 bg-surface",
        )}
      >
        {p.chosen && <Check className="size-3" strokeWidth={3} aria-hidden />}
      </span>
    </button>
  );
}

const Picture = memo(function Picture(p: TileProps) {
  const { item, chosen, open } = p;
  const name = nameOf(item);
  const { width, height, picture } = p.shape;
  const isNamedBelow = height !== null && height > picture;
  return (
    <div
      role="gridcell"
      aria-selected={chosen}
      className="group relative shrink-0"
      style={{ width }}
    >
      <button
        type="button"
        aria-label={name}
        title={isNamed(item.key) ? item.key : undefined}
        onClick={(e) => clicked(e, p)}
        className="block w-full text-left"
      >
        <span
          className={cn(
            "relative block rounded-sm outline-2 outline-transparent outline-offset-1",
            open && "outline-ink",
            chosen && "outline-accent",
          )}
          style={{ height: picture }}
        >
          <Thumb item={item} className="absolute inset-0 rounded-sm" />
          <State item={item} />
          {item.duration_ms != null && (
            <span className="num absolute right-1.5 bottom-1.5 rounded-xs bg-black/65 px-1 text-micro text-white">
              {clock(item.duration_ms, 0)}
            </span>
          )}
          {item.modality === "document" && item.page_count != null && isNamedBelow && (
            <span className="num absolute right-1.5 bottom-1.5 rounded-xs bg-black/65 px-1 text-micro text-white">
              {plural(item.page_count, "page")}
            </span>
          )}
        </span>
        {isNamedBelow && (
          <span className="mt-1 block h-6 truncate px-0.5 font-[560] text-small leading-6">
            {name}
          </span>
        )}
      </button>
      <Tick
        {...p}
        className={cn(
          "absolute top-0.5 left-0.5 rounded-sm",
          !chosen && !p.choosing && "opacity-0 focus-visible:opacity-100 group-hover:opacity-100",
        )}
      />
    </div>
  );
});

/** A recording to play or a text to read. */
const Card = memo(function Card(p: TileProps) {
  const { item, chosen, open, shape } = p;
  return (
    <div
      role="gridcell"
      aria-selected={chosen}
      className={cn(
        "group relative mb-3 shrink-0 overflow-hidden rounded-md bg-surface shadow-card",
        chosen && "bg-accent-soft",
        open && "outline-3 outline-accent outline-offset-1",
      )}
      style={{ width: shape.width }}
    >
      <button
        type="button"
        aria-label={nameOf(item)}
        title={isNamed(item.key) ? item.key : undefined}
        onClick={(e) => clicked(e, p)}
        className="absolute inset-0 rounded-[inherit] hover:bg-hover"
      />
      <div className="pointer-events-none h-full [&_[data-sound]]:pointer-events-auto">
        {item.modality === "audio" ? (
          <Sound item={item} height={shape.picture} onPlay={() => p.onPlay(p.index)} />
        ) : item.preview ? (
          <Words item={item} />
        ) : (
          <Thumb item={item} className="size-full rounded-none" />
        )}
      </div>
      <State item={item} />
      <Tick
        {...p}
        className={cn(
          "absolute top-0.5 right-0.5 z-1 rounded-sm",
          !chosen && !p.choosing && "opacity-0 focus-visible:opacity-100 group-hover:opacity-100",
        )}
      />
    </div>
  );
});

/** Only what needs waiting for or doing something about. */
function State({ item }: { item: Item }) {
  if (item.state === "ready") return null;
  return (
    <span
      title={item.error ?? "Being prepared"}
      className={cn(
        "absolute inset-x-1.5 bottom-1.5 flex items-center gap-1 rounded-xs bg-raised/95 px-1.5 py-0.5 text-micro",
        item.state === "failed" ? "text-bad" : "text-ink-2",
      )}
    >
      {item.state === "failed" ? (
        <CircleAlert className="size-3 shrink-0" aria-hidden />
      ) : (
        <Spinner className="size-3 shrink-0" />
      )}
      <span className="truncate">{item.error ?? "Being prepared"}</span>
    </span>
  );
}

const Row = memo(function Row(p: TileProps) {
  const { item } = p;
  const hasName = isNamed(item.key);
  const begins = item.speech ? quoted(item.speech) : hasName && item.preview;
  return (
    <div
      role="gridcell"
      aria-selected={p.chosen}
      className={cn(
        "relative grid w-full items-center gap-4 border-b px-2 text-small hover:bg-hover",
        p.open && "bg-pressed hover:bg-pressed",
        p.chosen && "bg-accent-soft hover:bg-accent-soft",
      )}
      style={{ gridTemplateColumns: p.tracks }}
    >
      <Tick {...p} className="relative z-1 max-sm:order-last" />
      {item.modality === "audio" && (
        <PlayButton
          recording={item}
          onPlay={() => p.onPlay(p.index)}
          className="absolute left-14 z-1 size-9 max-sm:left-2"
        />
      )}
      <button
        type="button"
        onClick={(e) => clicked(e, p)}
        className="flex min-w-0 items-center gap-3 rounded-xs text-left after:absolute after:inset-0"
      >
        {/* The words stand beside it already. */}
        {(item.thumb_url || !item.preview) && <Thumb item={item} className="h-9 w-12" />}
        <span className="min-w-0">
          <ItemName name={hasName ? item.key : nameOf(item)} />
          {item.state !== "ready" ? (
            <span
              className={cn(
                "block truncate text-caption",
                item.state === "failed" ? "text-bad" : "text-ink-3",
              )}
            >
              {item.error ?? "Being prepared"}
            </span>
          ) : (
            (p.isPhone || begins) && (
              <span className="block truncate text-caption text-ink-3">
                {p.isPhone && !begins
                  ? // The short ones, such as the size, are the last columns and come first here.
                    p.fields
                      .toReversed()
                      .map((f) => (
                        <span
                          key={f.id}
                          className="not-first:before:mx-1.5 not-first:before:content-['·'] empty:hidden"
                        >
                          {f.cell(item)}
                        </span>
                      ))
                  : begins}
              </span>
            )
          )}
        </span>
      </button>
      {!p.isPhone &&
        p.fields.map((f) => (
          <span key={f.id} className={cn("truncate", f.align === "right" && "num text-right")}>
            {f.cell(item)}
          </span>
        ))}
    </div>
  );
});
