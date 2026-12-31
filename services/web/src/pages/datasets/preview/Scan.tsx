/** A medical image: its slices to go through, in the window that shows what somebody looks for. */
import { Pause, Play } from "lucide-react";
import { type PointerEvent, useEffect, useMemo, useRef, useState } from "react";
import type { Shape } from "@/editor/canvas/geometry";
import type { Track } from "@/editor/types";
import { partsOf, shapeAt } from "@/editor/video/tracks";
import { paint, Volume, type Window } from "@/editor/volume/copy";
import { cn } from "@/lib/cn";
import { IconButton, Menu, messageOf, Notice, Slider, Spinner } from "@/ui";
import { type Drawn, Shapes, shapesOf, useRoom } from "./Picture";
import type { Shown } from "./Preview";

/** Opens the copy of a scan, and loads the other slices once the first one is there. */
function useVolume(url: string, isWhole: boolean) {
  const [volume, setVolume] = useState<Volume | null>(null);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    const stop = new AbortController();
    let quit = () => {};
    Volume.open(url, stop.signal).then(
      (opened) => {
        setVolume(opened);
        if (isWhole) quit = opened.loadAll(() => {});
      },
      (problem) => !stop.signal.aborted && setError(problem),
    );
    return () => {
      stop.abort();
      quit();
    };
  }, [url, isWhole]);
  return { volume, error };
}

/** What is drawn on one slice. */
function shapesOn(shapes: Shape[], n: number): Shape[] {
  return shapes.flatMap((shape) => {
    const data = shape.data as unknown as Track;
    if (!data.keyframes) return [shape];
    const at = shapeAt(data, n);
    return at ? [{ ...shape, data: at } as Shape] : [];
  });
}

/** The slice in the middle of the first thing that is marked. */
function middleOf(shapes: Shape[], slices: number): number | undefined {
  const track = shapes[0]?.data as unknown as Track | undefined;
  if (!track?.keyframes) return;
  const seen = partsOf(track, slices - 1).filter((part) => !part.hidden);
  const longest = seen.toSorted((a, b) => b.to - b.from - (a.to - a.from))[0];
  return longest && Math.floor((longest.from + longest.to) / 2);
}

export default function Scan({
  item,
  drawn,
  small,
}: {
  item: Shown;
  drawn?: Drawn;
  small?: boolean;
}) {
  const { volume, error } = useVolume(item.url!, !small);
  const shapes = useMemo(() => (drawn ? shapesOf(drawn) : []), [drawn]);
  if (error) {
    return (
      <Notice tone="bad" className="m-6">
        {messageOf(error)}
      </Notice>
    );
  }
  if (!volume) {
    return (
      <div className="absolute inset-0 grid place-items-center bg-black">
        {item.thumb_url ? (
          <img src={item.thumb_url} alt="" className="size-full object-contain opacity-60" />
        ) : (
          <Spinner className="text-white/60" />
        )}
      </div>
    );
  }
  return <Slices volume={volume} shapes={shapes} name={item.key} small={small} />;
}

function Slices({
  volume,
  shapes,
  name,
  small,
}: {
  volume: Volume;
  shapes: Shape[];
  name: string;
  small?: boolean;
}) {
  const { header } = volume;
  const [at, setAt] = useState(header.start);
  const [window, setWindow] = useState<Window | undefined>(header.windows?.[0]);
  const [isPlaying, setPlaying] = useState(false);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [room, box] = useRoom();
  const last = header.slices - 1;
  const go = (to: number) => setAt(Math.min(Math.max(to, 0), last));

  // Labels arrive after the scan, and are what somebody wants to see then.
  const middle = middleOf(shapes, header.slices);
  useEffect(() => {
    if (middle !== undefined) setAt(middle);
  }, [middle]);

  useEffect(() => {
    let isOver = false;
    const show = (slice: Parameters<typeof paint>[0]) => {
      const ctx = canvas.current?.getContext("2d");
      if (isOver || !ctx) return;
      const pixels = ctx.createImageData(header.width, header.height);
      paint(slice, header, window ?? { center: 0, width: 1 }, pixels.data);
      ctx.putImageData(pixels, 0, 0);
    };
    const ready = volume.now(at);
    if (ready) show(ready);
    else volume.slice(at).then(show, () => {});
    return () => {
      isOver = true;
    };
  }, [volume, header, at, window]);

  useEffect(() => {
    if (!isPlaying) return;
    const timer = setInterval(
      () => setAt((n) => (volume.has((n + 1) % header.slices) ? (n + 1) % header.slices : n)),
      1000 / (header.fps || 20),
    );
    return () => clearInterval(timer);
  }, [isPlaying, volume, header]);

  // React listens to wheels without being able to keep the page from scrolling.
  useEffect(() => {
    const element = room.current;
    if (!element || small || !last) return;
    let turned = 0;
    const turn = (e: WheelEvent) => {
      if (e.ctrlKey) return;
      e.preventDefault();
      turned += e.deltaMode ? e.deltaY * 20 : e.deltaY;
      const steps = Math.trunc(turned / 20);
      turned -= steps * 20;
      if (steps) setAt((n) => Math.min(Math.max(n + steps, 0), last));
    };
    element.addEventListener("wheel", turn, { passive: false });
    return () => element.removeEventListener("wheel", turn);
  }, [room, small, last]);

  // A finger or the mouse goes through the slices, the whole scan over the height of the picture.
  const drag = useRef<{ y: number; at: number } | null>(null);
  const dragging = {
    onPointerDown: (e: PointerEvent) => {
      if (small || !last) return;
      e.currentTarget.setPointerCapture(e.pointerId);
      drag.current = { y: e.clientY, at };
      setPlaying(false);
    },
    onPointerMove: (e: PointerEvent) => {
      if (small && last && e.pointerType === "mouse") {
        // Beside many others, moving over it is enough. Only slices that are shown are loaded.
        const across = e.clientX - e.currentTarget.getBoundingClientRect().left;
        return go(Math.round((across / Math.max(box.width, 1)) * last));
      }
      if (!drag.current) return;
      const share = (e.clientY - drag.current.y) / Math.max(box.height, 1);
      go(Math.round(drag.current.at + share * Math.min(header.slices, 160)));
    },
    onPointerUp: () => {
      drag.current = null;
    },
  };

  const [across = 1, down = 1] = header.spacing ?? [];
  const scale = Math.min(box.width / header.width, box.height / ((header.height * down) / across));
  const [width, height] = [header.width * scale, (header.height * scale * down) / across];
  const onSlice = useMemo(() => shapesOn(shapes, at), [shapes, at]);
  const { letters } = header;
  return (
    <div className="absolute inset-0 flex flex-col bg-black text-white" data-stage="turns">
      <div
        ref={room}
        {...dragging}
        className={cn(
          "relative min-h-0 flex-1 overflow-hidden",
          !small && last > 0 && "cursor-ns-resize touch-none",
        )}
      >
        {scale > 0 && (
          <div
            className="-translate-x-1/2 -translate-y-1/2 absolute top-1/2 left-1/2"
            style={{ width, height }}
          >
            <canvas
              ref={canvas}
              width={header.width}
              height={header.height}
              role="img"
              aria-label={last ? `${name}, slice ${at + 1} of ${header.slices}` : name}
              className="block size-full"
            />
            {onSlice.length > 0 && (
              // They are drawn as if pixels were square, and stretched with the picture.
              <Shapes shapes={onSlice} width={width} height={header.height * scale} scale={scale} />
            )}
          </div>
        )}
        {!small && letters && (
          <>
            <Letter className="top-1/2 left-3">{letters.left}</Letter>
            <Letter className="top-1/2 right-3">{letters.right}</Letter>
            <Letter className="top-2 left-1/2">{letters.top}</Letter>
            <Letter className="bottom-2 left-1/2">{letters.bottom}</Letter>
          </>
        )}
      </div>
      {!small && (last > 0 || header.windows?.length > 1) && (
        <div className="dark flex h-12 shrink-0 items-center gap-3 px-3 text-small">
          {header.fps && (
            <IconButton
              icon={isPlaying ? Pause : Play}
              label={isPlaying ? "Pause" : "Play"}
              onClick={() => setPlaying(!isPlaying)}
            />
          )}
          {last > 0 ? (
            <>
              <Slider
                aria-label="Slice"
                value={at}
                onChange={(n) => {
                  setPlaying(false);
                  go(n);
                }}
                min={0}
                max={last}
              />
              <span className="num shrink-0 text-white/70">
                {at + 1} of {header.slices}
              </span>
            </>
          ) : (
            <span className="flex-1" />
          )}
          {window && (
            <Menu
              trigger={
                <button
                  type="button"
                  className="shrink-0 rounded-sm px-2 py-1.5 text-white/85 hover:bg-white/10"
                >
                  {window.name}
                </button>
              }
              items={header.windows.map((w) => ({
                label: w.name,
                checked: w.name === window.name,
                onSelect: () => setWindow(w),
              }))}
            />
          )}
        </div>
      )}
    </div>
  );
}

/** The side of the patient, as radiologists expect it at the edges. */
const Letter = ({ className, children }: { className: string; children: string }) => (
  <span
    className={cn(
      "-translate-x-1/2 pointer-events-none absolute font-[600] text-small text-white/55",
      className,
    )}
  >
    {children}
  </span>
);
