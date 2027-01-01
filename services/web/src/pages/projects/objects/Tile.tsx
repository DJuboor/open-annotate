/** One object on the wall, with its outline over the picture that the server cut out. */
import { X } from "lucide-react";
import { memo, useState } from "react";
import { isDark } from "@/editor/canvas/draw";
import { cn } from "@/lib/cn";
import type { FoundObject } from "./work";

const SQUARE = 1.25; // a part of a picture that is longer than this is shown whole

/** The outline in the color of its class, on an edge that shows on every picture. */
export function Outline({
  object,
  part,
  color,
  fills,
}: {
  object: FoundObject;
  part: "near" | "wide";
  color: string;
  fills: boolean;
}) {
  const points = object.rings.map((ring) => `M${ring.map((p) => p.join(" ")).join("L")}Z`).join("");
  return (
    <svg
      aria-hidden="true"
      viewBox={object[part].box.join(" ")}
      preserveAspectRatio={`xMidYMid ${fills ? "slice" : "meet"}`}
      className="pointer-events-none absolute inset-0 size-full fill-none"
    >
      <path
        d={points}
        vectorEffect="non-scaling-stroke"
        className={cn("stroke-4", isDark(color) ? "stroke-white/70" : "stroke-black/50")}
      />
      <path d={points} vectorEffect="non-scaling-stroke" className="stroke-2" stroke={color} />
    </svg>
  );
}

export const ObjectTile = memo(function ObjectTile({
  object,
  index,
  color,
  current,
  selected,
  wrong,
}: {
  object: FoundObject;
  index: number;
  color: string;
  current: boolean;
  selected: boolean;
  /** Somebody tapped it, and it leaves with the page. */
  wrong: boolean;
}) {
  const [failed, setFailed] = useState(false);
  const [, , width, height] = object.near.box;
  const fills = Math.max(width / height, height / width) < SQUARE;
  return (
    <div
      data-tile={index}
      data-id={object.id}
      className="relative min-h-0 min-w-0 cursor-default select-none overflow-hidden bg-sunken"
    >
      {failed ? (
        <p className="grid size-full place-items-center px-2 text-center text-caption text-ink-3">
          This picture cannot be read
        </p>
      ) : (
        <img
          src={object.near.url}
          alt={object.name}
          draggable={false}
          onError={() => setFailed(true)}
          className={cn(
            "pointer-events-none absolute inset-0 size-full",
            fills ? "object-cover" : "object-contain",
          )}
        />
      )}
      <Outline object={object} part="near" color={color} fills={fills} />
      {wrong && (
        <span className="absolute inset-0 grid place-items-center bg-black/60 text-white">
          <span className="grid size-10 place-items-center rounded-full bg-bad-fill">
            <X className="size-6" aria-label="Wrong" />
          </span>
        </span>
      )}
      {selected && <span aria-hidden className="absolute inset-0 bg-accent/30" />}
      {(current || selected) && (
        <span
          aria-hidden
          className={cn(
            "absolute inset-0 ring-accent ring-inset",
            current ? "shadow-[inset_0_0_0_5.5px_var(--surface)] ring-4" : "ring-2",
          )}
        />
      )}
    </div>
  );
});
