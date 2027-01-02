/** The other two planes of a scan, cut out of its slices, with lines where somebody is. */
import { Maximize2, Minimize2 } from "lucide-react";
import { type PointerEvent, type ReactNode, useCallback, useEffect, useRef } from "react";
import { cn } from "@/lib/cn";
import { Button, IconButton, Kbd } from "@/ui";
import { useClasses, useSession } from "../context";
import type { Label } from "../types";
import type { Playback } from "../video/player";
import { useViewer } from "./context";
import { type Cut, cutOf, edgesOf } from "./cut";
import { type Place, type PlaneName, placeIn, pointIn } from "./planes";
import type { Framing } from "./screen";
import type { Viewer } from "./viewer";

export const ALL: PlaneName[] = ["slices", "rows", "columns"];
/** The plane that the key makes large. It leads back to the slices from any of them. */
export const SWAPS_WITH: PlaneName = "rows";

const EDGE = 22; // pixels at each side for the letters
const CLICK = 4; // pixels that the pointer may move in a click

/** The point where the planes cross, in the middle of a voxel. */
export const placeOf = (viewer: Viewer, player: Playback): Place => [
  ...viewer.state.at,
  Math.max(0, player.at) + 0.5,
];

/** Goes to a place: the slice, and where the other planes cut through it. */
export function goTo(viewer: Viewer, player: Playback, [x, y, z]: Place): void {
  const { width, height, slices } = viewer.header;
  const inside = (n: number, size: number) => Math.max(0, Math.min(size - 0.01, n));
  viewer.set({ at: [inside(x, width), inside(y, height)] });
  const n = Math.floor(inside(z, slices));
  if (n !== player.at) player.goto(n);
}

interface Drawing {
  picture: HTMLCanvasElement;
  edges: { path: Path2D; color: string }[];
}

export function PlaneView({
  viewer,
  player,
  name,
  className,
  children,
}: {
  viewer: Viewer;
  player: Playback;
  name: PlaneName;
  className?: string;
  children?: ReactNode;
}) {
  const session = useSession();
  const classes = useClasses();
  const host = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const framing = useRef<Framing | null>(null);
  const large = useViewer(viewer, (s) => s.large);
  const plane = viewer.plane(name);
  const isLarge = large === name;

  /** What is marked, once for each depth as long as no label changes. */
  const cut = useRef<{ key: unknown[]; drawing: Drawing | null }>({ key: [], drawing: null });
  const marks = useCallback(
    (depth: number): Drawing | null => {
      const { labels, hidden } = session.state;
      const key = [labels, hidden, depth, name];
      if (key.some((part, i) => part !== cut.current.key[i])) {
        const shown = [...labels.values()].filter(
          (l) => !hidden.has(l.id) && !hidden.has(l.class_id),
        );
        const found = cutOf(shown, viewer.header, viewer.plane(name), depth);
        const color = (label: Label) => classes.get(label.class_id)?.color ?? "#808080";
        cut.current = { key, drawing: found && drawn(found, viewer.plane(name), color) };
      }
      return cut.current.drawing;
    },
    [session, viewer, classes, name],
  );

  useEffect(() => {
    const ctx = canvas.current!.getContext("2d")!;
    const plane = viewer.plane(name);
    let asked = 0;
    const draw = () => {
      asked = 0;
      const { clientWidth: width, clientHeight: height } = host.current!;
      const ratio = window.devicePixelRatio || 1;
      if (!width || !height) return;
      const [w, h] = [Math.round(width * ratio), Math.round(height * ratio)];
      if (ctx.canvas.width !== w || ctx.canvas.height !== h)
        [ctx.canvas.width, ctx.canvas.height] = [w, h];
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, w, h);
      const scale = Math.min(
        (width - 16) / plane.width,
        (height - 16) / (plane.height * plane.tall),
      );
      const frame: Framing = {
        scale,
        tall: plane.tall,
        x: (width - plane.width * scale) / 2,
        y: (height - plane.height * plane.tall * scale) / 2,
      };
      framing.current = frame;
      const at = placeOf(viewer, player);
      const size = { width, height, ratio };
      viewer.screen.draw(ctx, size, plane, at, frame, viewer.state.shades);
      const found = marks(Math.floor(at[plane.fixed]));
      const down = scale * plane.tall;
      if (found) {
        ctx.setTransform(ratio * scale, 0, 0, ratio * down, ratio * frame.x, ratio * frame.y);
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(found.picture, 0, 0);
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        const to = new DOMMatrix([
          ratio * scale,
          0,
          0,
          ratio * down,
          ratio * frame.x,
          ratio * frame.y,
        ]);
        ctx.lineWidth = 1.25 * ratio;
        for (const { path, color } of found.edges) {
          const line = new Path2D();
          line.addPath(path, to);
          ctx.strokeStyle = color;
          ctx.stroke(line);
        }
      }
      // Where the other planes cut through this one, open in the middle.
      const [px, py] = pointIn(plane, at);
      const [x, y] = [(frame.x + px * scale) * ratio, (frame.y + py * down) * ratio];
      const from = (start: number) => Math.max(start, EDGE) * ratio;
      const to = (end: number, most: number) => Math.min(end, most - EDGE) * ratio;
      const [left, right] = [from(frame.x), to(frame.x + plane.width * scale, width)];
      const [top, bottom] = [from(frame.y), to(frame.y + plane.height * down, height)];
      const gap = 7 * ratio;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.strokeStyle = "rgb(120 235 245 / 0.75)";
      ctx.lineWidth = ratio;
      ctx.beginPath();
      ctx.moveTo(left, y);
      ctx.lineTo(Math.max(left, x - gap), y);
      ctx.moveTo(Math.min(right, x + gap), y);
      ctx.lineTo(right, y);
      ctx.moveTo(x, top);
      ctx.lineTo(x, Math.max(top, y - gap));
      ctx.moveTo(x, Math.min(bottom, y + gap));
      ctx.lineTo(x, bottom);
      ctx.stroke();
    };
    const ask = () => {
      asked ||= requestAnimationFrame(draw);
    };
    const stops = [
      viewer.store.subscribe(ask),
      player.store.subscribe((s, before) => s.frame !== before.frame && ask()),
      session.store.subscribe(
        (s, before) => (s.labels !== before.labels || s.hidden !== before.hidden) && ask(),
      ),
    ];
    const watch = new ResizeObserver(draw);
    watch.observe(host.current!);
    return () => {
      for (const stop of stops) stop();
      watch.disconnect();
      cancelAnimationFrame(asked);
    };
  }, [viewer, player, session, name, marks]);

  // One wheel notch is one step through this plane.
  useEffect(() => {
    const element = host.current!;
    let left = 0;
    const turn = (e: WheelEvent) => {
      e.preventDefault();
      if (e.ctrlKey) return;
      const { fixed } = viewer.plane(name);
      left += Math.abs(e.deltaY) >= 100 || e.deltaMode ? Math.sign(e.deltaY) : e.deltaY / 24;
      const by = Math.trunc(left);
      left -= by;
      const at = [...placeOf(viewer, player)] as [number, number, number];
      at[fixed] += fixed === 2 ? by * viewer.down : by;
      if (by) goTo(viewer, player, at);
    };
    element.addEventListener("wheel", turn, { passive: false });
    return () => element.removeEventListener("wheel", turn);
  }, [viewer, player, name]);

  const pressed = useRef<[x: number, y: number] | null>(null);
  const jump = (e: PointerEvent) => {
    const frame = framing.current;
    if (!frame) return;
    const { left, top } = e.currentTarget.getBoundingClientRect();
    const point = [
      (e.clientX - left - frame.x) / frame.scale,
      (e.clientY - top - frame.y) / (frame.scale * plane.tall),
    ] as const;
    goTo(viewer, player, placeIn(plane, point, placeOf(viewer, player)));
  };
  return (
    <div
      ref={host}
      className={cn("group/plane relative min-h-0 touch-none overflow-hidden bg-black", className)}
      onPointerDown={(e) => {
        if (e.button) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        pressed.current = [e.clientX, e.clientY];
        jump(e);
      }}
      onPointerUp={(e) => {
        const [x, y] = pressed.current ?? [Number.NaN, 0];
        pressed.current = null;
        if (Math.hypot(e.clientX - x, e.clientY - y) < CLICK)
          viewer.onPoint?.(placeOf(viewer, player), e.altKey);
      }}
      onPointerMove={(e) =>
        e.buttons === 1 && e.currentTarget.hasPointerCapture(e.pointerId) && jump(e)
      }
    >
      <canvas ref={canvas} aria-hidden className="absolute inset-0 size-full cursor-crosshair" />
      <Letters across={plane.across.letters} down={plane.down.letters} />
      <p className="pointer-events-none absolute top-1.5 left-2.5 text-caption text-white/70">
        {plane.title}
      </p>
      <span data-theme="dark" className="absolute top-0.5 right-0.5">
        {isLarge ? (
          <Button
            size="xs"
            variant="ghost"
            icon={Minimize2}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={() => viewer.set({ large: "slices" })}
          >
            Back to slices
            <Kbd keys="z" />
          </Button>
        ) : (
          <IconButton
            icon={Maximize2}
            label={`Make the ${plane.title.toLowerCase()} plane large`}
            keys={name === SWAPS_WITH ? "z" : undefined}
            size="sm"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={() => viewer.set({ large: name })}
          />
        )}
      </span>
      {children}
    </div>
  );
}

/** The labels of a plane as a small picture, and the lines around them. */
function drawn(
  { cells, labels }: Cut,
  plane: { width: number; height: number },
  colorOf: (label: Label) => string,
): Drawing {
  const picture = document.createElement("canvas");
  [picture.width, picture.height] = [plane.width, plane.height];
  const ctx = picture.getContext("2d")!;
  const pixels = ctx.createImageData(plane.width, plane.height);
  const colors = labels.map((label) => {
    const n = Number.parseInt(colorOf(label).slice(1), 16);
    return [n >> 16, (n >> 8) & 255, n & 255] as const;
  });
  for (let i = 0; i < cells.length; i++) {
    const color = colors[cells[i]! - 1];
    if (!color) continue;
    pixels.data.set([...color, 80], i * 4);
  }
  ctx.putImageData(pixels, 0, 0);
  const paths = edgesOf({ cells, labels }, plane.width, plane.height);
  return { picture, edges: paths.map((path, i) => ({ path, color: colorOf(labels[i]!) })) };
}

/** The sides of the patient, as radiologists expect them at the edges. */
export function Letters({
  across,
  down,
  top = "top-1.5",
}: {
  across: readonly [string, string] | null;
  down: readonly [string, string] | null;
  /** Where the upper one is, when something else is at the edge. */
  top?: string;
}) {
  const letter = (text: string | undefined, place: string) =>
    text && (
      <span
        aria-hidden
        className={cn(
          "pointer-events-none absolute font-[600] text-caption text-white/60 [text-shadow:0_0_3px_#000]",
          place,
        )}
      >
        {text}
      </span>
    );
  return (
    <>
      {letter(across?.[0], "-translate-y-1/2 top-1/2 left-2")}
      {letter(across?.[1], "-translate-y-1/2 top-1/2 right-2")}
      {letter(down?.[0], cn("-translate-x-1/2 left-1/2", top))}
      {letter(down?.[1], "-translate-x-1/2 bottom-1.5 left-1/2")}
    </>
  );
}
