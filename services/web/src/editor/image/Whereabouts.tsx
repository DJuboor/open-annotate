/** Where the pointer is on the earth, or on the glass of a slide. */
import { useEffect, useState } from "react";
import type { Board } from "../canvas/board";
import type { Ruler } from "./ruler";

export function Whereabouts({ board, ruler }: { board: Board; ruler: Ruler }) {
  const [place, setPlace] = useState<string | null>(null);
  useEffect(() => {
    const { host } = board.stage;
    const say = () => setPlace(board.pointer && ruler.where(board.pointer));
    // After the stage has told the board.
    host.addEventListener("pointermove", say);
    host.addEventListener("pointerleave", say);
    return () => {
      host.removeEventListener("pointermove", say);
      host.removeEventListener("pointerleave", say);
    };
  }, [board, ruler]);
  if (!place) return null;
  return (
    <p className="num pointer-events-none absolute bottom-3 left-3 rounded-sm bg-raised px-2 py-0.5 text-caption text-ink-2 shadow-pop pointer-coarse:hidden">
      {place}
    </p>
  );
}
