/** All slices of a scan with what is marked on them, the head at the top. Clicking goes there. */
import { type PointerEvent, useEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { useClasses, useEditor } from "../context";
import { isTrack } from "../types";
import { usePlayer } from "../video/context";
import type { Playback } from "../video/player";
import { useViewer } from "./context";
import { stackOf } from "./cut";
import type { Viewer } from "./viewer";

const LANE = 6; // pixels for each label
const MOST = 8; // labels that have a lane of their own

export function Rail({ viewer, player }: { viewer: Viewer; player: Playback }) {
  const { count } = player;
  const frame = usePlayer(player, (s) => s.frame);
  const labels = useEditor((s) => s.labels);
  const selected = useEditor((s) => s.selected);
  const hidden = useEditor((s) => s.hidden);
  const classes = useClasses();
  useViewer(viewer, (s) => (viewer.volume.loaded < count ? s.arrived : -1));
  const box = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [height, setHeight] = useState(0);
  const [hovered, setHovered] = useState<number | null>(null);
  const shown = [...labels.values()].filter(
    (l) => isTrack(l.data) && !hidden.has(l.id) && !hidden.has(l.class_id),
  );
  /** Counted from the top. */
  const placeOf = (n: number) => (viewer.down > 0 ? n : count - 1 - n);
  const lanes = Math.min(MOST, Math.max(1, shown.length));
  const width = 14 + lanes * LANE;

  useEffect(() => {
    const watch = new ResizeObserver(([entry]) => setHeight(entry!.contentRect.height));
    watch.observe(box.current!);
    return () => watch.disconnect();
  }, []);

  useEffect(() => {
    const ctx = canvas.current?.getContext("2d");
    if (!ctx || !height) return;
    const ratio = window.devicePixelRatio || 1;
    ctx.canvas.width = width * ratio;
    ctx.canvas.height = height * ratio;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    // Whole pixels, so that slices beside each other look like one piece.
    const y = (n: number) => Math.round((n / count) * height * ratio) / ratio;
    // What can be looked at without waiting.
    ctx.fillStyle = "rgb(255 255 255 / 0.09)";
    for (let n = 0; n < count; n++) {
      const from = n;
      while (n < count && viewer.volume.has(n)) n++;
      if (n > from)
        ctx.fillRect(5, y(Math.min(placeOf(from), placeOf(n - 1))), width - 10, y(n - from));
    }
    // The selected ones come last, so that they are on top where there are many.
    const order = shown
      .map((l, i) => ({ l, i }))
      .sort((a, b) => +selected.has(a.l.id) - +selected.has(b.l.id));
    for (const { l, i } of order) {
      const x = 7 + (i % lanes) * LANE;
      ctx.fillStyle = classes.get(l.class_id)?.color ?? "#808080";
      const dim = selected.size > 0 && !selected.has(l.id) ? 0.45 : 1;
      for (const [n, { computed }] of stackOf(l.data as never, count)) {
        const top = placeOf(n);
        const tall = Math.max(1, y(top + 1) - y(top));
        const bar = (from: number, wide: number, strength: number) => {
          ctx.globalAlpha = strength * dim;
          ctx.fillRect(x + from, y(top), wide, tall);
        };
        // Hollow where a model made it, thin where it was worked out from what somebody drew.
        if (computed === "model") {
          bar(0, LANE - 1, 0.3);
          for (const side of [0, LANE - 2]) bar(side, 1, 1);
        } else if (computed) bar(1, LANE - 3, 0.5);
        else bar(0, LANE - 1, 1);
      }
    }
    ctx.globalAlpha = 1;
  });

  const at = (e: PointerEvent) => {
    const { top } = e.currentTarget.getBoundingClientRect();
    return placeOf(
      Math.max(0, Math.min(count - 1, Math.floor(((e.clientY - top) / height) * count))),
    );
  };
  const now = Math.max(0, frame);
  const marked = hovered ?? now;
  return (
    <div
      ref={box}
      role="slider"
      tabIndex={0}
      aria-label="Slice"
      aria-orientation="vertical"
      aria-valuemin={1}
      aria-valuemax={count}
      aria-valuenow={now + 1}
      aria-valuetext={`Slice ${now + 1} of ${count}`}
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        player.goto(at(e));
      }}
      onPointerMove={(e) => {
        setHovered(at(e));
        if (e.buttons) player.goto(at(e));
      }}
      onPointerLeave={() => setHovered(null)}
      style={{ width }}
      className="relative my-3 shrink-0 cursor-pointer touch-none outline-none focus-visible:ring-2 focus-visible:ring-white/60 pointer-coarse:w-10!"
    >
      <canvas
        ref={canvas}
        aria-hidden
        style={{ width, height }}
        className="absolute inset-0 pointer-coarse:left-auto"
      />
      <span
        aria-hidden
        style={{ top: `${((placeOf(now) + 0.5) / count) * 100}%` }}
        className="-translate-y-1/2 pointer-events-none absolute inset-x-0 h-[3px] rounded-full bg-white shadow-[0_0_0_1px_rgb(0_0_0/0.6)]"
      />
      {hovered !== null && (
        <span
          aria-hidden
          style={{ top: `${((placeOf(marked) + 0.5) / count) * 100}%` }}
          className={cn(
            "-translate-y-1/2 num pointer-events-none absolute right-full z-10 mr-1 rounded-sm bg-raised px-1.5 py-0.5",
            "text-caption text-ink shadow-pop",
          )}
        >
          {marked + 1}
        </span>
      )}
    </div>
  );
}
