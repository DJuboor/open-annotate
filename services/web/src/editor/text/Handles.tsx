/** The ends of some words, to drag. With a finger they hang below the words, so it covers none. */
import { type PointerEvent, type RefObject, useLayoutEffect, useState } from "react";
import { cn } from "@/lib/cn";
import { placeAt } from "./keys";
import { useMarking } from "./marking";
import type { Passage, Range } from "./passage";
import { edgeScroll } from "./scrolling";

interface Caret {
  side: "start" | "end";
  x: number;
  y: number;
  h: number;
}

export function Handles({
  root,
  passage,
  part,
  range,
  version,
  dragging,
  onMove,
  onDone,
}: {
  root: RefObject<HTMLElement | null>;
  passage: Passage;
  part: string;
  range: Range;
  /** Changes when something was drawn again. */
  version: number;
  /** Words are being marked, and those under a handle must be found too. */
  dragging: boolean;
  /** While an end is dragged. */
  onMove: (range: Range) => void;
  /** Let go: the words it is now, or null when it was taken away from the finger. */
  onDone: (range: Range | null) => void;
}) {
  const touch = useMarking((s) => s.near === "touch");
  const [carets, setCarets] = useState<Caret[]>([]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: version says that lines moved
  useLayoutEffect(() => {
    const host = root.current;
    if (!host) return;
    const origin = host.getBoundingClientRect();
    const caret = (side: Caret["side"], unit: number, block: number): Caret[] => {
      const node = host.querySelector(`[data-block="${block}"] p`)?.firstChild;
      if (!node) return [];
      const at = document.createRange();
      at.setStart(node, unit - passage.blocks[block]!);
      let box = at.getBoundingClientRect();
      if (side === "start") {
        // Between two lines the browser says the end of the first one.
        at.setEnd(node, at.startOffset + 1);
        const letter = [...at.getClientRects()].at(-1);
        if (letter && letter.top > box.top + box.height / 2) box = letter;
      }
      return [{ side, x: box.left - origin.left, y: box.top - origin.top, h: box.height }];
    };
    setCarets([
      ...caret("start", range.start, passage.blockAt(range.start)),
      ...caret("end", range.end, passage.blockAt(range.end - 1)),
    ]);
  }, [root, passage, range.start, range.end, version]);

  const drag = (side: Caret["side"]) => (event: PointerEvent<HTMLElement>) => {
    event.preventDefault();
    event.stopPropagation();
    const handle = event.currentTarget;
    handle.setPointerCapture(event.pointerId);
    const other = side === "start" ? range.end : range.start;
    const line = handle
      .closest("[data-handle]")!
      .querySelector("[data-line]")!
      .getBoundingClientRect();
    // From the finger, which is below the words, to the middle of the line it moves.
    const by = {
      x: line.left + line.width / 2 - event.clientX,
      y: line.top + line.height / 2 - event.clientY,
    };
    const edge = edgeScroll(root.current!);
    let next: Range | null = null;
    handle.onpointermove = (e) => {
      edge.to(e.clientY);
      const place = placeAt(e.clientX + by.x, e.clientY + by.y);
      if (place?.part !== part || place.unit === other) return;
      const wanted = { start: Math.min(other, place.unit), end: Math.max(other, place.unit) };
      const words = e.altKey ? passage.trim(wanted) : passage.snap(wanted);
      if (!words) return;
      // Only the end that is dragged moves.
      next =
        place.unit > other ? { start: other, end: words.end } : { start: words.start, end: other };
      onMove(next);
    };
    handle.onpointerup = handle.onpointercancel = (e) => {
      handle.onpointermove = handle.onpointerup = handle.onpointercancel = null;
      edge.stop();
      onDone(e.type === "pointercancel" ? null : next);
    };
  };

  return carets.map(({ side, x, y, h }) => (
    <span
      key={side}
      aria-hidden
      data-handle={side}
      onPointerDown={touch ? undefined : drag(side)}
      className={cn(
        "absolute z-20 flex cursor-ew-resize touch-none select-none",
        // A finger takes the knob below the words. Beside them the next word can be tapped.
        (dragging || touch) && "pointer-events-none",
        // As wide as a space, so that words next to the label and in it can be selected from
        // their first letter on.
        !touch && (side === "start" ? "w-1.5 justify-end" : "w-1.5"),
        touch && (side === "start" ? "w-11 justify-end" : "w-11"),
      )}
      style={
        touch
          ? { left: side === "start" ? x - 43 : x - 1, top: y, height: h + 38 }
          : { left: side === "start" ? x - 5 : x - 1, top: y - 3, height: h + 6 }
      }
    >
      <span
        data-line
        className={cn("bg-accent", touch ? "w-0.5" : "w-[3px] rounded-full")}
        style={touch ? { height: h + 3 } : undefined}
      />
      {touch && (
        <span
          onPointerDown={drag(side)}
          className={cn(
            "absolute inset-x-0 bottom-0 touch-none",
            !dragging && "pointer-events-auto",
          )}
          style={{ top: h }}
        >
          <span
            className={cn(
              "absolute top-0.5 size-5 rounded-full bg-accent shadow-card",
              side === "start" ? "right-0 rounded-tr-none" : "left-0 rounded-tl-none",
            )}
          />
        </span>
      )}
    </span>
  ));
}
