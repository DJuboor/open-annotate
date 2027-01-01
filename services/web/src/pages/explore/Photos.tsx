/** Items as small pictures side by side, in a panel or a dialog. A recording takes a whole line. */
import { cn } from "@/lib/cn";
import { Skeleton, Thumb } from "@/ui";
import { SoundLine } from "./Card";
import type { ItemsAt } from "./data";

export function Photos({
  items,
  points,
  onOpen,
  className,
}: {
  items: ItemsAt;
  points: number[];
  onOpen: (n: number) => void;
  className?: string;
}) {
  return (
    <div className={cn("grid grid-cols-3 gap-1", className)}>
      {points.map((n) => {
        const item = items.at(n);
        if (item === null) return null;
        if (item?.modality === "audio") {
          return (
            <SoundLine key={n} item={item} onOpen={() => onOpen(n)} className="col-span-full" />
          );
        }
        return item ? (
          <button
            key={n}
            type="button"
            aria-label={item.key}
            title={item.key}
            onClick={() => onOpen(n)}
            className="rounded-sm transition-[scale] active:scale-[0.97]"
          >
            <Thumb item={item} className="aspect-square w-full rounded-sm" />
          </button>
        ) : (
          <Skeleton key={n} className="aspect-square h-auto w-full rounded-sm" />
        );
      })}
    </div>
  );
}
