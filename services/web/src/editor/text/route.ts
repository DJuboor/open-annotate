/** The way of the line that shows a link between two labels. */
import type { Rect } from "./pieces";

/** Pixels below the words: between their underline and the names of the next line, or its letters. */
export const DEEP = { roomy: 11, tight: 5 };
const MARGIN = 14; // left of the text, where lines go up and down
export const TURN = 4; // radius of a corner

/**
 * A line that never crosses a word: below the words, and from one line of the text to another
 * in the margin. Lines with the same place in the margin lie on top of each other.
 */
export function route(
  a: Rect,
  b: Rect,
  lane: number,
  deep: number,
): { path: string; middle: [number, number] } {
  const [x1, x2] = [a.x + Math.min(a.w / 2, 30), b.x + Math.min(b.w / 2, 14)];
  const [y1, y2] = [a.y + a.h + 3, b.y + b.h + 3];
  const [low, end] = [a.y + a.h + deep, b.y + b.h + deep];
  if (Math.abs(b.y - a.y) < a.h) {
    const way = x2 > x1 ? 1 : -1;
    const turn = Math.min(TURN, Math.abs(x2 - x1) / 2);
    return {
      path: `M${x1} ${y1}V${low - turn}Q${x1} ${low} ${x1 + way * turn} ${low}H${x2 - way * turn}Q${x2} ${low} ${x2} ${low - turn}V${y2}`,
      middle: [(x1 + x2) / 2, low],
    };
  }
  const left = -MARGIN + (lane % 3) * 4;
  const down = end > low ? 1 : -1;
  return {
    path: [
      `M${x1} ${y1}V${low - TURN}Q${x1} ${low} ${x1 - TURN} ${low}`,
      `H${left + TURN}Q${left} ${low} ${left} ${low + down * TURN}`,
      `V${end - down * TURN}Q${left} ${end} ${left + TURN} ${end}`,
      `H${x2 - TURN}Q${x2} ${end} ${x2} ${end - TURN}V${y2}`,
    ].join(""),
    middle: [Math.max(left + 40, (left + x2) / 2), end],
  };
}
