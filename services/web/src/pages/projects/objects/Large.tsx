/** One object as large as the wall, with more of its picture around it. The keys stay the same. */
import { ArrowLeft } from "lucide-react";
import { type PointerEvent, useRef } from "react";
import { percent } from "@/lib/format";
import { IconButton } from "@/ui";
import { Outline } from "./Tile";
import type { FoundObject } from "./work";

const SWIPE = 48; // pixels

export function Large({
  object,
  color,
  onStep,
  onClose,
}: {
  object: FoundObject;
  color: string;
  onStep: (by: 1 | -1) => void;
  onClose: () => void;
}) {
  const from = useRef<number | null>(null);
  const end = (e: PointerEvent) => {
    const by = e.clientX - (from.current ?? e.clientX);
    from.current = null;
    if (Math.abs(by) > SWIPE) onStep(by < 0 ? 1 : -1);
  };
  return (
    <section
      aria-label={object.name}
      onPointerDown={(e) => {
        from.current = e.pointerType === "touch" ? e.clientX : null;
      }}
      onPointerUp={end}
      className="absolute inset-0 z-20 flex touch-pan-y flex-col bg-canvas"
    >
      <header className="flex h-12 shrink-0 items-center gap-2 px-2">
        <IconButton icon={ArrowLeft} label="Back to all" keys="space" onClick={onClose} />
        <h2 className="min-w-0 truncate font-[600]">{object.name}</h2>
        {object.confidence !== null && (
          <span className="num shrink-0 text-ink-3">{percent(object.confidence)} sure</span>
        )}
      </header>
      <div className="relative min-h-0 flex-1 bg-stage">
        {/* The small one shows until the large one is there. */}
        <img
          key={object.id}
          src={object.wide.url}
          alt={object.name}
          draggable={false}
          className="absolute inset-0 size-full object-contain"
        />
        <Outline object={object} part="wide" color={color} fills={false} />
      </div>
    </section>
  );
}
