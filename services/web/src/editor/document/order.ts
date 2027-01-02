/** Saying in which order the blocks of a page are read, by clicking them, and showing it. */
import type { Board, Buttons, Tool } from "../canvas/board";
import { ACTIVE, drawArrow, formOf, isDark, toScreen, type View } from "../canvas/draw";
import type { Shape } from "../canvas/geometry";
import type { StageEvent, StageSize } from "../canvas/stage";
import { follow, type Link, linksOf } from "../order";
import type { RelationType } from "../types";

/** Click the blocks one after the other. */
export class OrderTool implements Tool {
  readonly makes = [];
  readonly cursor = "pointer";
  private trail: string[] = [];
  private undoing = false;

  constructor(
    private readonly board: Board,
    readonly type: RelationType,
  ) {}

  /** The block that the next one comes after. Undo may have taken back the last clicks. */
  get last(): string | undefined {
    const { labels } = this.board.session.state;
    const linked = (from: string, to: string) =>
      linksOf(labels.values(), this.type.id).some(
        ({ data }) => data.source === from && data.target === to,
      );
    while (this.trail.length > 1 && !linked(this.trail.at(-2)!, this.trail.at(-1)!))
      this.trail.pop();
    const last = this.trail.at(-1);
    return last && labels.has(last) ? last : undefined;
  }

  get busy(): boolean {
    return !this.undoing && this.trail.length > 0;
  }

  get hint(): string {
    const { touch } = this.board.state;
    if (!this.last) return `${touch ? "Tap" : "Click"} what comes first`;
    return touch ? "Tap what comes next" : "Click what comes next. Escape starts somewhere else";
  }

  get buttons(): Buttons {
    return { finish: "Done" };
  }

  /** The order is complete, and with it what a reviewer changed by hand. */
  finish(): void {
    const { review } = this.board.session;
    this.board.pickTool("select");
    if (review?.state.editing) review.done();
  }

  down(event: StageEvent): void {
    const { session } = this.board;
    const hit = this.under(event);
    const { last } = this;
    if (!hit || hit.id === last) return;
    if (last)
      session.change((draft) => follow(draft, session.state.labels, this.type.id, last, hit.id));
    this.trail.push(hit.id);
    session.hover(null);
  }

  /** The smallest block, because figures and tables may hold others. */
  private under({ point }: StageEvent): Shape | undefined {
    const area = (s: Shape) => {
      const { x0, y0, x1, y1 } = formOf(s).bounds;
      return (x1 - x0) * (y1 - y0);
    };
    return this.board
      .under(point)
      .filter((s) => s.look !== "ghost")
      .sort((a, b) => area(a) - area(b))[0];
  }

  move(event: StageEvent): void {
    this.board.session.hover(this.under(event)?.id ?? null);
  }
  up(): void {}

  back(): void {
    if (this.trail.length > 1) {
      this.undoing = true; // or else undo would ask this tool again
      this.board.session.undo();
      this.undoing = false;
    } else this.trail = [];
  }

  cancel(): void {
    this.trail = [];
  }

  paint(ctx: CanvasRenderingContext2D, view: View, size: StageSize): void {
    const { pointer } = this.board;
    const from = this.last && this.board.shape(this.last);
    if (!pointer || !from) return;
    const { x0, y0 } = formOf(from).bounds;
    drawArrow(ctx, size, toScreen(view, [x0, y0]), toScreen(view, pointer), ACTIVE);
  }
}

/** Draws the number of each block at its corner, and how they follow each other. */
export function paintSteps(
  ctx: CanvasRenderingContext2D,
  view: View,
  size: StageSize,
  board: Board,
  steps: ReadonlyMap<string, number>,
  links: readonly Link[],
): void {
  if (!steps.size || board.state.peeking) return;
  const corner = (id: string) => {
    const shape = board.shape(id);
    if (!shape) return null;
    const { x0, y0 } = formOf(shape).bounds;
    return toScreen(view, [x0, y0]);
  };
  if (board.tool instanceof OrderTool) {
    for (const { data } of links) {
      const [from, to] = [corner(data.source), corner(data.target)];
      if (from && to) drawArrow(ctx, size, from, to, ACTIVE);
    }
  }
  ctx.setTransform(size.ratio, 0, 0, size.ratio, 0, 0);
  ctx.font = '600 11px "Hanken Grotesk Variable", system-ui, sans-serif';
  ctx.textBaseline = "middle";
  ctx.textAlign = "center";
  for (const shape of board.shapes) {
    const step = steps.get(shape.id);
    const at = step && corner(shape.id);
    if (!at) continue;
    const text = String(step);
    const width = Math.max(18, ctx.measureText(text).width + 10);
    ctx.beginPath();
    ctx.roundRect(at[0] - width / 2, at[1] - 9, width, 18, 9);
    ctx.fillStyle = shape.color;
    ctx.fill();
    ctx.strokeStyle = "#fff";
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.fillStyle = isDark(shape.color) ? "#fff" : "#111";
    ctx.fillText(text, at[0], at[1] + 0.5);
  }
  ctx.textAlign = "left";
}
