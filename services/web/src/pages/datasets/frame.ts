import {
  type MouseEvent,
  type PointerEvent,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import type { GridProps } from "./Grid";

/** The space between pictures. */
export const GAP = 12;

/** What scrolls the page that an element is on. */
export const scrollerOf = (element: HTMLElement) => element.closest<HTMLElement>("[data-scroll]")!;

type Frame = [x1: number, y1: number, x2: number, y2: number];

/** Selecting by drawing a frame. Near an edge of the window the list scrolls along. */
export function useFrame({
  box,
  items,
  columns,
  tile,
  height,
  canChoose,
  onFrame,
}: Pick<GridProps, "items" | "canChoose" | "onFrame"> & {
  box: RefObject<HTMLDivElement | null>;
  columns: number;
  tile: number;
  height: number;
}) {
  const [frame, setFrame] = useState<Frame | null>(null);
  const start = useRef<{ x: number; y: number; add: boolean } | null>(null);
  const pointer = useRef({ x: 0, y: 0 });
  const drawn = useRef(false);
  const timer = useRef(0);

  const spansOf = useCallback(
    ([x1, y1, x2, y2]: Frame): [number, number][] => {
      const step = tile + GAP;
      const left = Math.max(0, Math.floor((Math.min(x1, x2) + GAP) / step));
      const right = Math.min(columns - 1, Math.floor(Math.max(x1, x2) / step));
      const first = Math.max(0, Math.floor(Math.min(y1, y2) / height));
      const last = Math.min(
        Math.ceil(items.total / columns) - 1,
        Math.floor(Math.max(y1, y2) / height),
      );
      if (left > right || first > last) return [];
      const end = items.total - 1;
      if (left === 0 && right === columns - 1) {
        return [[first * columns, Math.min(last * columns + right, end)]];
      }
      const spans: [number, number][] = [];
      for (let r = first; r <= last; r++) {
        if (r * columns + left <= end) {
          spans.push([r * columns + left, Math.min(r * columns + right, end)]);
        }
      }
      return spans;
    },
    [columns, tile, height, items.total],
  );

  const follow = () => {
    const from = start.current;
    if (!from) return;
    const r = box.current!.getBoundingClientRect();
    const next: Frame = [from.x, from.y, pointer.current.x - r.left, pointer.current.y - r.top];
    if (!drawn.current && Math.hypot(next[2] - from.x, next[3] - from.y) < 6) return;
    drawn.current = true;
    setFrame(next);
    onFrame(spansOf(next), from.add, false);
  };
  const scrollAlong = () => {
    if (!box.current) return;
    const page = scrollerOf(box.current);
    const r = page.getBoundingClientRect();
    const { y } = pointer.current;
    const by = y < r.top + 60 ? y - r.top - 60 : y > r.bottom - 40 ? y - r.bottom + 40 : 0;
    if (by && drawn.current) {
      page.scrollTop += by / 3;
      follow();
    }
    if (start.current) timer.current = requestAnimationFrame(scrollAlong);
  };
  const stop = () => {
    cancelAnimationFrame(timer.current);
    start.current = null;
    setFrame(null);
  };
  useEffect(() => () => cancelAnimationFrame(timer.current), []);

  return {
    frame,
    onPointerDown(e: PointerEvent<HTMLDivElement>) {
      if (!canChoose || e.button !== 0 || e.pointerType === "touch") return;
      const r = box.current!.getBoundingClientRect();
      start.current = {
        x: e.clientX - r.left,
        y: e.clientY - r.top,
        add: e.shiftKey || e.metaKey || e.ctrlKey,
      };
      pointer.current = { x: e.clientX, y: e.clientY };
      drawn.current = false;
      timer.current = requestAnimationFrame(scrollAlong);
    },
    onPointerMove(e: PointerEvent<HTMLDivElement>) {
      if (!start.current) return;
      pointer.current = { x: e.clientX, y: e.clientY };
      const before = drawn.current;
      follow();
      if (!before && drawn.current) e.currentTarget.setPointerCapture(e.pointerId);
    },
    onPointerUp() {
      if (drawn.current && frame) onFrame(spansOf(frame), start.current?.add ?? false, true);
      stop();
    },
    onPointerCancel: stop,
    // Letting go over a picture must not open it.
    onClickCapture(e: MouseEvent) {
      if (!drawn.current) return;
      drawn.current = false;
      e.stopPropagation();
    },
  };
}
