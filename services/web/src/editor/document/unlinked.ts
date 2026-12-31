/** Marks labels that need a relation and have none yet. */
import type { Board } from "../canvas/board";
import { formOf, toScreen, type View } from "../canvas/draw";
import type { Point } from "../canvas/geometry";
import type { StageSize } from "../canvas/stage";

const NEED = "#d6006c"; // pages are white, whatever the theme

export function paintUnlinked(
  ctx: CanvasRenderingContext2D,
  view: View,
  size: StageSize,
  board: Board,
  unlinked: ReadonlyMap<string, string>,
): void {
  if (!unlinked.size || board.state.peeking) return;
  ctx.setTransform(size.ratio, 0, 0, size.ratio, 0, 0);
  for (const shape of board.shapes) {
    if (!unlinked.has(shape.id)) continue;
    const { x1, y0 } = formOf(shape).bounds;
    const [x, y] = toScreen(view, [x1, y0]);
    drawNeed(ctx, [x + 13, y + 6]); // next to it, where no handle is
  }
}

function drawNeed(ctx: CanvasRenderingContext2D, [x, y]: Point): void {
  ctx.beginPath();
  ctx.arc(x, y, 8, 0, 7);
  ctx.fillStyle = NEED;
  ctx.fill();
  ctx.strokeStyle = "#fff";
  ctx.lineWidth = 1.5;
  ctx.stroke();
  ctx.font = '700 11px "Hanken Grotesk Variable", system-ui, sans-serif';
  ctx.textBaseline = "middle";
  ctx.textAlign = "center";
  ctx.fillStyle = "#fff";
  ctx.fillText("!", x, y + 0.5);
  ctx.textAlign = "left";
}
