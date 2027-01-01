/** Boxes, and tables in a box: drag from corner to corner, or click both corners. */

import type { Payloads } from "../../types";
import type { Board, Tool } from "../board";
import { INK, toScreen, type View } from "../draw";
import { boxFrom, type Point, type ShapeData } from "../geometry";
import type { StageEvent, StageSize } from "../stage";
import { label } from "./select";

export class BoxTool implements Tool {
  readonly makes: readonly ["bbox" | "table"];
  readonly cursor = "crosshair";
  private from: Point | null = null;
  private to: Point = [0, 0];
  private pressed: Point | null = null;

  /**
   * @param tableIn Makes a table of the box that was drawn.
   * @param onTable Hears of each new one.
   */
  constructor(
    private readonly board: Board,
    private readonly tableIn?: (box: Payloads["bbox"]) => Payloads["table"],
    private readonly onTable?: (id: string) => void,
  ) {
    this.makes = [tableIn ? "table" : "bbox"];
  }

  get busy(): boolean {
    return this.from !== null;
  }

  get hint(): string {
    if (this.board.state.touch)
      return this.tableIn ? "Draw a box around the table" : "Draw a box with one finger";
    if (this.tableIn)
      return this.busy
        ? "Click the opposite corner"
        : "Drag a box around the table, or click two corners";
    return this.busy
      ? "Click the opposite corner. Shift makes a square, Alt draws from the middle"
      : "Drag a box, or click two corners";
  }

  get aim(): Point | null {
    return this.from && this.to;
  }

  down(event: StageEvent): void {
    this.pressed = event.screen;
    if (this.from) return this.move(event);
    this.from = this.to = this.board.snapped(event.point);
  }

  move(event: StageEvent): void {
    if (!this.from) return;
    const [x, y] = this.board.snapped(event.point);
    const [fx, fy] = this.from;
    const side = Math.max(Math.abs(x - fx), Math.abs(y - fy));
    this.to = event.shift ? [fx + Math.sign(x - fx) * side, fy + Math.sign(y - fy) * side] : [x, y];
    this.middle = event.alt;
  }
  private middle = false;

  private box() {
    const [a, b] = [this.from!, this.to];
    const start: Point = this.middle ? [2 * a[0] - b[0], 2 * a[1] - b[1]] : a;
    return boxFrom(this.board.inside(start), this.board.inside(b));
  }

  up(event: StageEvent): void {
    if (!this.from || !this.pressed) return;
    this.move(event);
    const box = this.box();
    const far = Math.hypot(event.screen[0] - this.pressed[0], event.screen[1] - this.pressed[1]);
    const large = Math.min(box.w, box.h) >= this.board.px(2) && Math.min(box.w, box.h) > 0;
    if (large) {
      this.from = null;
      const data: ShapeData = this.tableIn?.(box) ?? box;
      const id = this.board.create(this.makes[0], data);
      if (id) this.onTable?.(id);
    } else if (event.touch) {
      this.from = null;
      if (far < 12) this.board.select.click(event);
    } else if (far > 4) this.from = null; // a line is not a box
  }

  release(): void {
    this.cancel();
  }

  cancel(): void {
    this.from = null;
    this.pressed = null;
  }

  paint(ctx: CanvasRenderingContext2D, view: View, size: StageSize): void {
    const { pointer } = this.board;
    if (!pointer) return;
    ctx.setTransform(size.ratio, 0, 0, size.ratio, 0, 0);
    if (!this.from) {
      if (!this.board.state.touch) crosshair(ctx, toScreen(view, pointer), size);
      return;
    }
    const box = this.box();
    const color = this.board.classFor(...this.makes)?.color ?? INK;
    const [x, y] = toScreen(view, [box.x, box.y]);
    const [w, h] = [box.w * view.scale, box.h * view.scale * (view.tall ?? 1)];
    ctx.fillStyle = color;
    ctx.globalAlpha = 0.15;
    ctx.fillRect(x, y, w, h);
    ctx.globalAlpha = 1;
    ctx.strokeStyle = "rgb(255 255 255 / 0.9)";
    ctx.lineWidth = 4;
    ctx.strokeRect(x, y, w, h);
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.strokeRect(x, y, w, h);
    if (box.w && box.h)
      label(ctx, view, size, pointer, `${Math.round(box.w)} × ${Math.round(box.h)}`);
  }
}

/** Lines through the pointer, to line a corner up with the edges of a thing. */
export function crosshair(ctx: CanvasRenderingContext2D, [x, y]: Point, size: StageSize): void {
  const [cx, cy] = [Math.round(x) + 0.5, Math.round(y) + 0.5];
  for (const [color, shift] of [
    ["rgb(0 0 0 / 0.35)", 1],
    ["rgb(255 255 255 / 0.75)", 0],
  ] as const) {
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(cx + shift, 0);
    ctx.lineTo(cx + shift, size.height);
    ctx.moveTo(0, cy + shift);
    ctx.lineTo(size.width, cy + shift);
    ctx.stroke();
  }
}
