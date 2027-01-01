/** The words of the selected segment in the waveform: where each begins and ends, and what it is. */
import { FAMILY } from "../names";
import type { Range } from "./segments";
import { type Edge, edgesOf, type Word } from "./words";

const LEAST = 14; // pixels that a word needs on average, for its edges to be told apart
const LEAST_FINGER = 44;
const FONT = `11px ${FAMILY}`;

/** Whether words are far enough apart to show their edges, or to take hold of them. */
export const hasRoom = (words: readonly Word[], range: Range, scale: number, finger = false) =>
  ((range.end - range.start) * scale) / words.length >= (finger ? LEAST_FINGER : LEAST);

/** The edge closest to a time, within a distance. */
export function edgeNear(
  words: readonly Word[],
  range: Range,
  ms: number,
  within: number,
): Edge | undefined {
  const [best] = edgesOf(words, range)
    .filter((e) => Math.abs(e.at - ms) <= within)
    .sort((a, b) => Math.abs(a.at - ms) - Math.abs(b.at - ms));
  return best;
}

export function drawWords(
  ctx: CanvasRenderingContext2D,
  words: readonly Word[],
  range: Range,
  x: (ms: number) => number,
  [top, bottom]: [number, number],
  { color, ink }: { color: string; ink: string },
): void {
  ctx.save();
  ctx.fillStyle = color;
  ctx.globalAlpha = 0.55;
  for (const { at } of edgesOf(words, range))
    ctx.fillRect(x(at) - 0.5, top + 16, 1, bottom - top - 16);
  ctx.globalAlpha = 1;
  ctx.fillStyle = ink;
  ctx.font = FONT;
  ctx.textBaseline = "middle";
  ctx.textAlign = "center";
  let free = -Infinity; // where the last name ends
  for (const { text, start_ms, end_ms } of words) {
    const middle = (x(start_ms) + x(end_ms)) / 2;
    const half = ctx.measureText(text).width / 2;
    if (middle - half < free) continue;
    ctx.fillText(text, middle, top + 9);
    free = middle + half + 5;
  }
  ctx.restore();
}
