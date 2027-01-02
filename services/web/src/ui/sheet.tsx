/** The panel at the lower edge of a phone, for what stands at the side of a wide screen. */
import {
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { cn } from "@/lib/cn";

/** How much of it is open: its beginning, half of the screen, or nearly all of it. */
export type SheetSize = "peek" | "half" | "full";
const ORDER: SheetSize[] = ["peek", "half", "full"];
/** Pixels of the grip above everything else. */
const GRIP = 24;
const NO_SIZES = { height: null, rows: [] };

/**
 * Always shows its beginning. People drag it up for the rest, or tap the grip, and what is behind
 * it stays usable. It takes the room of its beginning and grows over what is above. Nothing behind
 * it moves, unless the page makes room for it.
 */
export function BottomSheet({
  label,
  size,
  onSize,
  peek = 120,
  fits,
  isLed,
  footer,
  children,
}: {
  /** What a screen reader calls it. */
  label: string;
  size: SheetSize;
  onSize: (size: SheetSize) => void;
  /** Pixels that show at least, without the footer. */
  peek?: number;
  /** It is never taller than what is in it, and a map behind it is told how much it covers. */
  fits?: boolean;
  /** What is in it scrolls to what comes next by itself, also while only its beginning shows. */
  isLed?: boolean;
  /** Stays in reach of the thumb: the one thing to do next. */
  footer?: ReactNode;
  children: ReactNode;
}) {
  const room = useRef<HTMLDivElement>(null);
  const sheet = useRef<HTMLElement>(null);
  const foot = useRef<HTMLDivElement>(null);
  const inside = useRef<HTMLDivElement>(null);
  const { height: inner, rows } = useSizes(inside);
  const [footing, setFooting] = useState(0); // pixels
  const [dragged, setDragged] = useState<number | null>(null);
  const start = useRef<{ y: number; height: number; moves: [at: number, y: number][] } | null>(
    null,
  );
  useLayoutEffect(() => {
    const watch = new ResizeObserver(() => setFooting(foot.current?.offsetHeight ?? 0));
    if (foot.current) watch.observe(foot.current);
    return () => watch.disconnect();
  }, []);

  // Its first line says what comes next, also after somebody read on in it.
  useLayoutEffect(() => {
    if (size === "peek" && !isLed && inside.current) inside.current.scrollTop = 0;
  }, [size, isLed]);

  /** Pixels of all there is, with the grip. */
  const all = fits && inner !== null ? inner + GRIP : Number.POSITIVE_INFINITY;
  const isAll = all <= peek;
  // Where a list begins in it, no line of that is cut in two.
  const row = fits ? rows.findLast((end) => end + GRIP <= peek) : undefined;
  const beginning = row ?? peek - GRIP;
  const pixels = (of: number) => `calc(${of + footing}px + env(safe-area-inset-bottom))`;
  const least = pixels(Math.min(beginning + GRIP, all));
  const most = (height: string) =>
    Number.isFinite(all) ? `min(${height}, ${pixels(all)})` : height;
  const heights = { peek: least, half: most(`max(${least}, 54dvh)`), full: most("90dvh") };
  /** The same in pixels, to say which one is closest. */
  const measured = (): Record<SheetSize, number> => {
    const [smallest, screen] = [room.current!.offsetHeight, window.innerHeight];
    const largest = all + footing;
    return {
      peek: smallest,
      half: Math.min(largest, Math.max(smallest, screen * 0.54)),
      full: Math.min(largest, screen * 0.9),
    };
  };

  /** One size larger, and from the largest back to the smallest. */
  const next = () => onSize(ORDER[(ORDER.indexOf(size) + 1) % ORDER.length]!);

  const down = (e: PointerEvent) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    start.current = { y: e.clientY, height: sheet.current!.offsetHeight, moves: [] };
  };
  const move = (e: PointerEvent) => {
    const from = start.current;
    if (!from) return;
    from.moves = [...from.moves.slice(-4), [e.timeStamp, e.clientY]];
    const { peek, full } = measured();
    setDragged(Math.min(full, Math.max(peek, from.height + from.y - e.clientY)));
  };
  const up = () => {
    const from = start.current;
    start.current = null;
    setDragged(null);
    if (!from) return;
    if (dragged === null || Math.abs(dragged - from.height) < 6) return next(); // a tap
    const [first, last] = [from.moves[0]!, from.moves.at(-1)!];
    const speed = (first[1] - last[1]) / Math.max(last[0] - first[0], 1);
    const rest = dragged + speed * 160; // where it would come to a stop by itself
    const at = measured();
    onSize(ORDER.reduce((a, b) => (Math.abs(at[b] - rest) < Math.abs(at[a] - rest) ? b : a)));
  };
  const onKeyDown = (e: KeyboardEvent) => {
    const by = { ArrowUp: 1, ArrowDown: -1 }[e.key];
    if (!by) return;
    e.preventDefault();
    onSize(ORDER[Math.min(Math.max(ORDER.indexOf(size) + by, 0), 2)]!);
  };

  return (
    <div ref={room} className="relative z-10 shrink-0" style={{ height: least }}>
      <section
        ref={sheet}
        aria-label={label}
        data-size={size}
        className={cn(
          "absolute inset-x-0 bottom-0 flex flex-col rounded-t-xl bg-raised pb-[env(safe-area-inset-bottom)] shadow-card",
          dragged === null && "transition-[height] duration-420 ease-sheet",
        )}
        style={{ height: dragged ?? heights[size] }}
      >
        <button
          type="button"
          disabled={isAll}
          aria-expanded={size !== "peek"}
          aria-label={size === "full" ? `Make ${label} small` : `Show more of ${label}`}
          onPointerDown={down}
          onPointerMove={move}
          onPointerUp={up}
          onPointerCancel={() => {
            start.current = null;
            setDragged(null);
          }}
          onKeyDown={onKeyDown}
          onClick={(e) => e.detail === 0 && next()} // Enter and Space; a tap is handled above
          className="flex h-6 w-full shrink-0 touch-none items-center justify-center rounded-t-xl"
        >
          <span aria-hidden className={cn("h-1 w-10 rounded-full bg-line-2", isAll && "hidden")} />
        </button>
        <div
          ref={inside}
          className={cn(
            "flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain",
            // Anything else fades out, or half a line would stand at its end.
            fits &&
              size === "peek" &&
              !isAll &&
              !row &&
              "[mask-image:linear-gradient(to_top,transparent,black_1rem)]",
          )}
        >
          {children}
        </div>
        <div ref={foot} className="shrink-0">
          {footer}
        </div>
      </section>
      {/* What the sheet will cover, at once and not step by step, so a map moves only once. */}
      {fits && (
        <div
          aria-hidden
          data-panel
          className="pointer-events-none invisible fixed inset-x-0 bottom-0"
          style={{ height: size === "peek" ? 0 : heights.half }}
        />
      )}
    </div>
  );
}

/** How high everything in a box is that scrolls, also when that is less than the box. */
function useSizes(box: RefObject<HTMLElement | null>) {
  const [sizes, setSizes] = useState<{ height: number | null; rows: number[] }>(NO_SIZES);
  useLayoutEffect(() => {
    const { current } = box;
    if (!current) return;
    const measure = () => {
      const { scrollHeight, clientHeight, scrollTop } = current;
      const all = document.createRange();
      all.selectNodeContents(current);
      const isMore = scrollHeight > clientHeight + 1;
      const top = current.getBoundingClientRect().top - scrollTop;
      const height = Math.ceil(isMore ? scrollHeight : all.getBoundingClientRect().height);
      // Where the first rows of a list end. No more than these can be in sight at the start.
      const rows = [...current.querySelectorAll("li")]
        .slice(0, 6)
        .map((row) => Math.ceil(row.getBoundingClientRect().bottom - top));
      setSizes((before) =>
        before.height === height && String(before.rows) === String(rows)
          ? before
          : { height, rows },
      );
    };
    const resized = new ResizeObserver(measure);
    const watch = () => {
      resized.disconnect();
      for (const child of current.children) resized.observe(child);
      measure();
    };
    const changed = new MutationObserver(watch);
    changed.observe(current, { childList: true });
    watch();
    return () => {
      resized.disconnect();
      changed.disconnect();
    };
  }, [box]);
  return sizes;
}
