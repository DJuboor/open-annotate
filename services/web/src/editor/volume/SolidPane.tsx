/** The things that are marked as solids, to see at once where a slice was forgotten. */
import { type PointerEvent, useEffect, useRef } from "react";
import { cn } from "@/lib/cn";
import { useClasses, useEditor, useSession } from "../context";
import { isTrack } from "../types";
import { SolidView, solidOf } from "./solid";
import { isFilled } from "./stack";
import type { Viewer } from "./viewer";

const START = { around: -0.45, above: 0.25 }; // from the front, a little from the side and above
const QUIET = 250; // ms without a change, after which they are worked out again

/** Whether there is something to see in it. */
export const useSolids = (): boolean =>
  useEditor((s) => {
    for (const { data } of s.labels.values()) if (isTrack(data) && isFilled(data)) return true;
    return false;
  });

export function SolidPane({ viewer, className }: { viewer: Viewer; className?: string }) {
  const session = useSession();
  const classes = useClasses();
  const host = useRef<HTMLDivElement>(null);
  const view = useRef({ ...START, draw: () => {} });

  useEffect(() => {
    // Its own canvas each time, because one whose card was given back cannot be used again.
    const canvas = document.createElement("canvas");
    canvas.className = "absolute inset-0 size-full";
    host.current!.prepend(canvas);
    const solid = new SolidView(canvas, viewer.header);
    let asked = 0;
    let timer: ReturnType<typeof setTimeout>;
    const draw = () => {
      asked = 0;
      const ratio = Math.min(2, window.devicePixelRatio || 1);
      const { clientWidth: width, clientHeight: height } = host.current!;
      const { around, above } = view.current;
      if (width && height)
        solid.draw(Math.round(width * ratio), Math.round(height * ratio), around, above);
    };
    const ask = () => {
      asked ||= requestAnimationFrame(draw);
    };
    view.current.draw = ask;
    const build = () => {
      const { labels, hidden } = session.state;
      const shown = [...labels.values()].filter(
        (l) => !hidden.has(l.id) && !hidden.has(l.class_id),
      );
      solid.show(
        solidOf(shown, viewer.header, (label) => {
          const n = Number.parseInt((classes.get(label.class_id)?.color ?? "#808080").slice(1), 16);
          return [n >> 16, (n >> 8) & 255, n & 255];
        }),
      );
      ask();
    };
    build();
    const stop = session.store.subscribe((s, before) => {
      if (s.labels === before.labels && s.hidden === before.hidden) return;
      clearTimeout(timer);
      timer = setTimeout(build, QUIET);
    });
    const watch = new ResizeObserver(draw);
    watch.observe(host.current!);
    return () => {
      stop();
      clearTimeout(timer);
      cancelAnimationFrame(asked);
      watch.disconnect();
      solid.destroy();
      canvas.remove();
    };
  }, [viewer, session, classes]);

  const turn = (e: PointerEvent) => {
    if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
    const { current } = view;
    current.around -= e.movementX / 110;
    current.above = Math.max(-1.5, Math.min(1.5, current.above + e.movementY / 110));
    current.draw();
  };
  return (
    <div
      ref={host}
      role="img"
      aria-label="What is marked, as solid things. Drag to turn them"
      title="Drag to turn. Double-click for the front"
      className={cn(
        "relative min-h-0 cursor-grab touch-none overflow-hidden bg-black active:cursor-grabbing",
        className,
      )}
      onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
      onPointerMove={turn}
      onDoubleClick={() => {
        Object.assign(view.current, START);
        view.current.draw();
      }}
    >
      <p className="pointer-events-none absolute top-1.5 left-2.5 text-caption text-white/70">
        What is marked
      </p>
    </div>
  );
}
