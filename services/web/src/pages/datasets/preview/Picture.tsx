/** An image as large as there is room, with labels over it. A click shows its real pixels. */
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Schemas } from "@/api/client";
import { drawShapes } from "@/editor/canvas/draw";
import type { Shape } from "@/editor/canvas/geometry";
import { cn } from "@/lib/cn";
import { MODALITIES, Notice } from "@/ui";
import type { Shown } from "./Preview";

export interface Drawn {
  labels: Schemas["AnnotationOut"][];
  schema: Schemas["LabelSchema"];
}

const DRAWN = new Set(["bbox", "polygon", "polyline", "keypoints", "mask", "table"]);
/** Browsers show no canvas much larger than this. */
const MOST_PIXELS = 16_000_000;

export function shapesOf({ labels, schema }: Drawn): Shape[] {
  const classes = new Map(schema.classes?.map((c) => [c.id, c]));
  return labels
    .filter((l) => DRAWN.has(l.kind))
    .map((l) => {
      const c = classes.get(l.class_id);
      return {
        id: l.id,
        kind: l.kind,
        data: l.data,
        color: c?.color ?? "#ffffff",
        name: c?.name ?? "",
        skeleton: c?.skeleton,
      } as unknown as Shape;
    });
}

/** The element that a picture fills, and how much room it has. */
export function useRoom() {
  const room = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const element = room.current;
    if (!element) return;
    const measure = () => setBox({ width: element.clientWidth, height: element.clientHeight });
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(element);
    return () => watch.disconnect();
  }, []);
  return [room, box] as const;
}

export function Picture({ item, drawn, small }: { item: Shown; drawn?: Drawn; small?: boolean }) {
  const [room, box] = useRoom();
  const shapes = useMemo(() => (drawn ? shapesOf(drawn) : []), [drawn]);
  const [natural, setNatural] = useState({ width: item.width ?? 0, height: item.height ?? 0 });
  const [real, setReal] = useState(false);
  const [broken, setBroken] = useState(false);
  const { width, height } = natural;
  const fits = width ? Math.min(box.width / width, box.height / height) : 0;
  // A small picture is made larger, but not so much that only its pixels are seen.
  const scale = real ? 1 : Math.min(fits, 6);
  const canZoom = fits < 1;
  return (
    <div
      ref={room}
      data-stage={real ? "zoomed" : undefined}
      className={cn("absolute inset-0 grid place-items-center", real && "overflow-auto")}
    >
      {broken ? (
        <Notice tone="bad">This picture could not be loaded.</Notice>
      ) : (
        <button
          type="button"
          disabled={!canZoom && !real}
          aria-label={real ? "Fit into the window" : "Show in full size"}
          onClick={() => setReal(!real)}
          className={cn(
            "relative block bg-center bg-contain bg-no-repeat",
            real ? "cursor-zoom-out!" : canZoom && "cursor-zoom-in!",
          )}
          style={{
            width: width * scale || undefined,
            height: height * scale || undefined,
            backgroundImage: item.thumb_url ? `url("${item.thumb_url}")` : undefined,
          }}
        >
          <img
            src={(small && !real && item.thumb_url) || item.url!}
            alt={`${MODALITIES.image.name}: ${item.key}`}
            draggable={false}
            onLoad={(e) => {
              const { naturalWidth, naturalHeight } = e.currentTarget;
              if (!width) setNatural({ width: naturalWidth, height: naturalHeight });
            }}
            onError={() => setBroken(true)}
            className={cn("block size-full max-w-none", !width && "invisible")}
          />
          {drawn && scale > 0 && (
            <Shapes shapes={shapes} width={width * scale} height={height * scale} scale={scale} />
          )}
        </button>
      )}
    </div>
  );
}

export function Shapes({
  shapes,
  width,
  height,
  scale,
}: {
  shapes: Shape[];
  width: number;
  height: number;
  scale: number;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const element = canvas.current!;
    const ratio = Math.min(devicePixelRatio, Math.sqrt(MOST_PIXELS / (width * height)));
    element.width = Math.round(width * ratio);
    element.height = Math.round(height * ratio);
    const ctx = element.getContext("2d")!;
    let frame = 0;
    const draw = () => {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, element.width, element.height);
      const done = drawShapes(
        ctx,
        shapes,
        { scale, x: 0, y: 0 },
        { width, height, ratio },
        { fill: 0.14, names: width > 420 }, // on a small picture they would hide what they name
      );
      if (!done) frame = requestAnimationFrame(draw);
    };
    draw();
    return () => cancelAnimationFrame(frame);
  }, [shapes, width, height, scale]);
  return <canvas ref={canvas} className="pointer-events-none absolute inset-0 size-full" />;
}
