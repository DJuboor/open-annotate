/**
 * Draws up to a million points and lets people move through them. It knows nothing about the API:
 * the page hands it what to show and is told what people do.
 */
import { Check } from "lucide-react";
import { type Ref, useEffect, useImperativeHandle, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { count as inWords } from "@/lib/format";
import { useShortcuts } from "@/lib/shortcuts";
import { type Bits, countBits } from "./bits";
import type { Box, Rect } from "./camera";
import type { MapPoints } from "./find";
import type { How, Tool } from "./gestures";
import type { LookOf } from "./pictures";
import { type MapMark, type MapName, type Spot, Stage } from "./stage";

export interface MapHandle {
  /** Shows the whole map. */
  fit(): void;
  /** Flies to points, or to a box from 0 to 1 over the whole width and the whole height. */
  flyTo(target: readonly number[] | Bits | Box): void;
  /** Stays at what is in sight now, whatever panels open or close from now on. */
  hold(): void;
  /** 2 shows everything twice as large, 0.5 half as large. */
  zoom(by: number): void;
}

export interface MapCanvasProps {
  ref?: Ref<MapHandle>;
  points: MapPoints;
  /** For each point the number of its color in the palette. */
  codes: Uint8Array<ArrayBuffer>;
  /** Up to 256 CSS colors, or tokens such as "var(--need)". Without one, points are --map-point. */
  palette: readonly string[];
  /** The points that are there. Null means all of them. */
  shown?: Bits | null;
  /** When given, all other points step back, such as those that a search did not find. */
  bright?: Bits | null;
  selected?: Bits | null;
  /** Points that need somebody: larger, in --need, and above the others. */
  marked?: Bits | null;
  names?: readonly MapName[];
  /** Numbered places in the order of a list. */
  marks?: readonly MapMark[];
  onMark?: (id: string) => void;
  /** Where panels lie over the map, in pixels from its top left. Names and views keep clear of them. */
  avoid?: readonly Rect[];
  /** What points look like from close by. */
  looks?: LookOf;
  /** They look like cards of their first words, and not like pictures. */
  cards?: boolean;
  /** Asks for the points that `looks` did not know. Each point is asked for once. */
  onNeedPictures?: (points: number[]) => void;
  tool?: Tool;
  /** The point under the pointer and where it is, or null. While the map moves there is none. */
  onHover?: (n: number | null, at: Spot) => void;
  /** Somebody clicked or tapped a point, or the empty ground. */
  onPick?: (n: number | null) => void;
  /** The points in an outline that somebody drew. */
  onDraw?: (bits: Bits, how: How) => void;
  /** A picture that nobody can move, such as on a page that scrolls. */
  still?: boolean;
  className?: string;
}

const NOTHING: readonly never[] = [];

export function MapCanvas(props: MapCanvasProps) {
  const { ref, points, codes, palette, shown = null, bright = null } = props;
  const { selected = null, marked = null, names = NOTHING, marks = NOTHING } = props;
  const { avoid = NOTHING, looks, cards = false, tool = "move", still = false } = props;
  const host = useRef<HTMLDivElement>(null);
  const layers = useRef<HTMLDivElement>(null);
  const markHost = useRef<HTMLDivElement>(null);
  const [stage, setStage] = useState<Stage | null>(null);
  const [impossible, setImpossible] = useState(false);
  const latest = useRef(props);
  latest.current = props;

  useEffect(() => {
    let made: Stage;
    try {
      made = new Stage(host.current!, layers.current!, markHost.current!, {
        onHover: (n, at) => latest.current.onHover?.(n, at),
        onPick: (n) => latest.current.onPick?.(n),
        onDraw: (bits, how) => latest.current.onDraw?.(bits, how),
        onNeedPictures: (wanted) => latest.current.onNeedPictures?.(wanted),
        lookOf: (n) => (latest.current.looks ? latest.current.looks(n) : null),
      });
    } catch (error) {
      console.error(error);
      setImpossible(true);
      return;
    }
    setStage(made);
    return () => {
      made.destroy();
      setStage(null);
    };
  }, []);

  useEffect(() => stage?.setCards(cards), [stage, cards]);
  useEffect(() => stage?.setAvoid(avoid), [stage, avoid]);
  // Points come first: the others are lists with a value for each of them.
  useEffect(() => stage?.setPoints(points), [stage, points]);
  useEffect(() => stage?.setCodes(codes), [stage, codes]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: other points have no sets of their own yet
  useEffect(
    () => stage?.setSets({ shown, bright, marked, selected }),
    [stage, points, shown, bright, marked, selected],
  );
  useEffect(() => stage?.setPalette(palette), [stage, palette]);
  useEffect(() => stage?.setNames(names), [stage, names]);
  useEffect(() => stage?.setMarks(marks), [stage, marks]);
  useEffect(() => stage?.setTool(tool), [stage, tool]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: another function may know more pictures
  useEffect(() => stage?.redraw(), [stage, looks]);

  useImperativeHandle(
    ref,
    () => ({
      fit: () => stage?.fit(),
      flyTo: (target) => stage?.flyTo(target),
      hold: () => stage?.camera.hold(),
      zoom: (by) => stage?.zoom(by),
    }),
    [stage],
  );

  const onMap = () => !!host.current?.contains(document.activeElement);
  const step = (keys: string, dx: number, dy: number) => ({
    keys,
    repeat: true,
    when: onMap,
    run: () => stage?.step(dx, dy),
  });
  const group = "Map";
  useShortcuts(
    [
      { keys: ["+", "="], label: "Zoom in", group, repeat: true, run: () => stage?.zoom(1.5) },
      { keys: "-", label: "Zoom out", group, repeat: true, run: () => stage?.zoom(1 / 1.5) },
      { keys: "0", label: "Show the whole map", group, run: () => stage?.fit() },
      step("arrowleft", -1, 0),
      step("arrowright", 1, 0),
      step("arrowup", 0, -1),
      step("arrowdown", 0, 1),
      {
        keys: ["enter", "shift+enter", "alt+enter"],
        label: tool === "draw" ? "Choose everything in sight" : "Open what is in the middle",
        group,
        when: () => document.activeElement === host.current,
        run: (e) => stage?.enter(e.altKey ? "remove" : e.shiftKey ? "add" : "new"),
      },
      { keys: "escape", when: () => !!stage?.outline, run: () => stage?.cancel() },
    ],
    stage !== null && !still,
  );

  if (impossible) {
    return (
      <div className={cn("grid h-full place-items-center p-6 text-center", props.className)}>
        <p className="max-w-sm text-ink-2">
          This browser cannot draw the map, because WebGL 2 is missing or switched off. Turn on
          hardware acceleration in its settings, or open the page in another browser.
        </p>
      </div>
    );
  }
  const items = shown ? countBits(shown) : points.count;
  const about = `Map of ${inWords(items)} ${items === 1 ? "item" : "items"}. Similar ones are close together.`;
  if (still) {
    return (
      <div
        ref={host}
        role="img"
        aria-label={about}
        className={cn("pointer-events-none relative h-full overflow-hidden", props.className)}
      >
        <div ref={layers} className="absolute inset-0" />
        <div ref={markHost} />
      </div>
    );
  }
  return (
    <div
      ref={host}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: the arrow keys move the map
      tabIndex={0}
      role="application"
      aria-label={`${about} Arrow keys move it, plus and minus zoom, and Enter ${tool === "draw" ? "chooses everything in sight" : "opens the item in the middle"}.`}
      onPointerDown={(e) => e.currentTarget.focus({ preventScroll: true })}
      onContextMenu={(e) => e.preventDefault()}
      className={cn(
        "relative h-full touch-none select-none overflow-hidden bg-[var(--map)] [-webkit-touch-callout:none]",
        // The ring lies on top, because the drawing would cover one around the element itself.
        "outline-none after:pointer-events-none after:absolute after:inset-0 after:z-2",
        "focus-visible:after:shadow-[inset_0_0_0_3px_var(--accent)]",
        props.className,
      )}
    >
      <div ref={layers} className="absolute inset-0" />
      <div ref={markHost} className={cn(tool === "draw" && "pointer-events-none opacity-60")}>
        {marks.map((mark) => (
          <button
            key={mark.id}
            type="button"
            title={mark.label}
            aria-label={`${mark.number}: ${mark.label}${mark.state === "done" ? ", done" : ""}`}
            aria-current={mark.state === "current" || undefined}
            onClick={() => props.onMark?.(mark.id)}
            onFocus={() => stage?.reveal(mark)}
            className={cn(
              "-top-3.5 -left-3.5 absolute grid size-7 place-items-center rounded-full border-2 font-semibold text-caption",
              // Fingers get more than the circle to hit.
              "after:absolute after:-inset-2 after:rounded-full",
              "transition-[opacity,visibility] data-left-out:invisible data-left-out:opacity-0",
              MARKS[mark.state],
            )}
          >
            {mark.state === "done" ? (
              <Check className="size-3.5" strokeWidth={2.75} />
            ) : (
              mark.number
            )}
          </button>
        ))}
      </div>
    </div>
  );
}

const MARKS: Record<MapMark["state"], string> = {
  open: "border-[var(--need)] bg-[color-mix(in_srgb,var(--map)_84%,transparent)] text-[color-mix(in_oklab,var(--need)_65%,var(--ink))]",
  current: "-m-[3px] z-1 size-[34px] border-[var(--need)] bg-[var(--need)] text-[var(--map)]",
  done: "border-accent bg-[color-mix(in_srgb,var(--map)_84%,transparent)] text-accent",
};
