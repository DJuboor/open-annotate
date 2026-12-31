/** Small pictures of all pages, with the labels on them. */
import { useVirtualizer } from "@tanstack/react-virtual";
import { TriangleAlert } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useStore } from "zustand";
import { cn } from "@/lib/cn";
import { count, plural } from "@/lib/format";
import { Popover } from "@/ui";
import { formOf } from "../canvas/draw";
import { THUMB } from "./pages";
import type { Viewer } from "./viewer";

const HIGH = 104; // of the longer side on screen
const ROW = HIGH + 32;

/** Where people are in a document on a phone. A tap shows all pages. */
export function PageButtonOfPhone({ viewer }: { viewer: Viewer }) {
  const page = useStore(viewer.store, (s) => s.page);
  const [isOpen, setOpen] = useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: another page was chosen
  useEffect(() => setOpen(false), [page]);
  return (
    <Popover
      open={isOpen}
      onOpenChange={setOpen}
      align="end"
      className="h-[60dvh] w-44 p-0"
      trigger={
        <button
          type="button"
          aria-label={`Page ${page + 1} of ${viewer.pages.count}, show all pages`}
          className="num absolute right-3 bottom-3 h-10 rounded-full bg-raised px-3.5 font-[560] text-small shadow-pop"
        >
          {page + 1} of {viewer.pages.count}
        </button>
      }
    >
      <PageList viewer={viewer} className="h-full w-full" />
    </Popover>
  );
}

export function PageList({ viewer, className }: { viewer: Viewer; className?: string }) {
  const { pages } = viewer;
  const page = useStore(viewer.store, (s) => s.page);
  const scroller = useRef<HTMLDivElement>(null);
  const virtual = useVirtualizer({
    count: pages.count,
    getScrollElement: () => scroller.current,
    estimateSize: () => ROW,
    overscan: 2,
    paddingStart: 8,
  });
  const rows = virtual.getVirtualItems();
  const [from, to] = [rows[0]?.index ?? 0, rows.at(-1)?.index ?? -1];
  useEffect(() => {
    const timer = setTimeout(
      () => viewer.list(Array.from({ length: to - from + 1 }, (_, i) => from + i)),
      60,
    );
    return () => clearTimeout(timer);
  }, [viewer, from, to]);
  useEffect(() => virtual.scrollToIndex(page, { align: "auto" }), [virtual, page]);

  return (
    <nav
      ref={scroller}
      aria-label="Pages"
      className={cn("w-32 shrink-0 overflow-y-auto", className)}
    >
      <ol className="relative" style={{ height: virtual.getTotalSize() }}>
        {rows.map(({ index, start }) => (
          <li
            key={index}
            className="absolute inset-x-0 top-0"
            style={{ height: ROW, transform: `translateY(${start}px)` }}
          >
            <PageButton viewer={viewer} page={index} current={index === page} />
          </li>
        ))}
      </ol>
    </nav>
  );
}

function PageButton({ viewer, page, current }: { viewer: Viewer; page: number; current: boolean }) {
  const { pages } = viewer;
  const drawn = useStore(viewer.store, (s) => s.drawn);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [width, height] = pages.sizes[page]!;
  const scale = HIGH / Math.max(width, height);
  const labels = viewer.shapesOn(page);
  const wrong = pages.broken.get(page);

  // biome-ignore lint/correctness/useExhaustiveDependencies: drawn says that something changed
  useEffect(() => {
    const ctx = canvas.current!.getContext("2d")!;
    const { width: w, height: h } = ctx.canvas;
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, w, h);
    const picture = pages.thumb(page);
    if (picture) ctx.drawImage(picture.canvas, 0, 0, w, h);
    const zoom = w / width;
    ctx.globalAlpha = 0.45;
    for (const shape of labels) {
      const { x0, y0, x1, y1 } = formOf(shape).bounds;
      ctx.fillStyle = shape.color;
      ctx.fillRect(
        x0 * zoom,
        y0 * zoom,
        Math.max(2, (x1 - x0) * zoom),
        Math.max(2, (y1 - y0) * zoom),
      );
    }
    ctx.globalAlpha = 1;
  }, [drawn, labels, page, width, height]);

  return (
    <button
      type="button"
      aria-current={current ? "page" : undefined}
      aria-label={`Page ${page + 1}, ${wrong ?? plural(labels.length, "label")}`}
      title={wrong}
      onClick={() => viewer.goTo(page)}
      className="group flex h-full w-full flex-col items-center justify-end gap-1 pb-1.5 text-caption"
    >
      <span
        className={cn(
          "relative ring-1 ring-line-2 transition-shadow group-hover:ring-ink-4",
          current && "ring-2 ring-accent group-hover:ring-accent",
        )}
      >
        <canvas
          ref={canvas}
          width={Math.round((width * THUMB) / Math.max(width, height))}
          height={Math.round((height * THUMB) / Math.max(width, height))}
          style={{ width: width * scale, height: height * scale }}
          className="block"
        />
        {wrong && <TriangleAlert className="absolute inset-0 m-auto size-4 text-bad" aria-hidden />}
      </span>
      <span
        className={cn(
          "num flex h-4.5 w-24 justify-between px-1 text-ink-3",
          current && "font-medium text-ink",
        )}
      >
        {page + 1}
        {labels.length > 0 && (
          <span aria-hidden className="font-normal text-ink-3">
            {count(labels.length)}
          </span>
        )}
      </span>
    </button>
  );
}
