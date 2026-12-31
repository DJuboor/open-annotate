/** Dragging the rows of a short list by their grip, with a mouse, a pen or a finger. */
import { GripVertical } from "lucide-react";
import { type PointerEvent, useRef, useState } from "react";
import { cn } from "@/lib/cn";

export interface Order {
  /** The row that is dragged, and the place where it would go: before the row that is there. */
  drag: { from: number; to: number } | null;
  start: (e: PointerEvent, from: number) => void;
  move: (e: PointerEvent) => void;
  end: () => void;
  cancel: () => void;
}

/** @param onMove Gets the place before the move, and the one after it. */
export function useOrder(onMove: (from: number, to: number) => void): Order {
  const [drag, setDrag] = useState<Order["drag"]>(null);
  const rows = useRef<HTMLElement[]>([]);
  return {
    drag,
    start: (e, from) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      const list = e.currentTarget.closest("ul")!;
      rows.current = [...list.children].filter((r): r is HTMLElement => r instanceof HTMLElement);
      setDrag({ from, to: from });
    },
    move: (e) => {
      if (!drag) return;
      const below = rows.current.findIndex((r) => {
        const { top, height } = r.getBoundingClientRect();
        return e.clientY < top + height / 2;
      });
      setDrag({ ...drag, to: below < 0 ? rows.current.length : below });
    },
    end: () => {
      if (drag) {
        const to = drag.to > drag.from ? drag.to - 1 : drag.to;
        if (to !== drag.from) onMove(drag.from, to);
      }
      setDrag(null);
    },
    cancel: () => setDrag(null),
  };
}

export const Grip = ({ order, index }: { order: Order; index: number }) => (
  <span
    aria-hidden
    title="Drag to move it"
    onPointerDown={(e) => order.start(e, index)}
    onPointerMove={order.move}
    onPointerUp={order.end}
    onPointerCancel={order.cancel}
    className="in-[fieldset:disabled]:hidden grid h-7 w-4 shrink-0 cursor-grab touch-none place-items-center text-ink-4 hover:text-ink-2 pointer-coarse:h-11 pointer-coarse:w-7"
  >
    <GripVertical className="size-3.5 pointer-coarse:size-4.5" />
  </span>
);

/** Shows on a row where the dragged one would go. */
export const orderLook = ({ drag }: Order, index: number, count: number) =>
  cn(
    drag?.from === index && "opacity-40",
    drag && drag.to === index && "shadow-[0_-2px_0_var(--accent)]",
    drag && index === count - 1 && drag.to === count && "shadow-[0_2px_0_var(--accent)]",
  );
