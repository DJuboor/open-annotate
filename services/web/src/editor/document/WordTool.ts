/**
 * Boxes on a page with words: click a word, drag over several, or drag a frame around them.
 * The box fits the words exactly. With Alt, where there are no words, and for classes that hold more
 * than words, such as tables and pictures, it is just drawn.
 */
import type { Tool } from "../canvas/board";
import { INK, toScreen, type View } from "../canvas/draw";
import { type Bounds, boxFrom, overlaps, type Point, type Shape, union } from "../canvas/geometry";
import type { StageEvent, StageSize } from "../canvas/stage";
import { crosshair } from "../canvas/tools/box";
import type { Payloads } from "../types";
import type { Viewer } from "./viewer";
import { middleOf, type Word } from "./words";

export class WordTool implements Tool {
  readonly makes = ["bbox"] as const;
  readonly cursor = "crosshair";
  private from: Point | null = null;
  private to: Point = [0, 0];
  private pressed: Point | null = null;
  private free = false;
  /** The drag started on a word, so every word it touches counts, not only those inside. */
  private reading = false;

  constructor(
    private readonly viewer: Viewer,
    /** Told about a box for which somebody has to type the text. */
    private readonly onUnread: (id: string) => void,
  ) {}

  get busy(): boolean {
    return this.from !== null;
  }

  get hint(): string {
    const { words, pages, page } = this.viewer;
    if (pages.broken.has(page)) return "";
    if (this.board.state.touch) {
      if (words?.length && this.snaps)
        return "Tap a word, or draw over several. Scroll with two fingers";
      return "Draw a box with one finger. Scroll with two";
    }
    if (this.busy && !this.pressed) return "Click the opposite corner";
    if (words?.length && !this.snaps) return "Drag a box around all of it, or click two corners";
    if (words?.length) return "Click a word, or drag over several. Hold Alt to draw freely";
    if (words) return "This page has no text to snap to. Drag a box, or click two corners";
    return "Drag a box, or click two corners";
  }

  private get board() {
    return this.viewer.board;
  }

  private get snaps(): boolean {
    return this.board.classFor("bbox")?.snaps !== false;
  }

  get aim(): Point | null {
    return this.pressed && this.to;
  }

  private wordAt(point: Point): Word | undefined {
    const spot = around(point, this.board.px(2));
    return this.viewer.words?.find((w) => overlaps(w.box, spot));
  }

  down(event: StageEvent): void {
    this.pressed = event.screen;
    this.free = event.alt || !this.snaps;
    if (this.from) return this.move(event);
    this.from = this.to = this.free
      ? this.board.snapped(event.point)
      : this.board.inside(event.point);
    this.reading = !this.free && !!this.wordAt(event.point);
  }

  move(event: StageEvent): void {
    this.free = event.alt || !this.snaps;
    if (this.from)
      this.to = this.free ? this.board.snapped(event.point) : this.board.inside(event.point);
  }

  private frame(): Payloads["bbox"] {
    return boxFrom(this.from!, this.to);
  }

  /** The words that the frame means. */
  private caught(): Word[] {
    if (this.free || !this.from) return [];
    const { x, y, w, h } = this.frame();
    const frame = { x0: x, y0: y, x1: x + w, y1: y + h };
    return (this.viewer.words ?? []).filter((word) =>
      this.reading ? overlaps(word.box, frame) : overlaps(around(middleOf(word.box), 0), frame),
    );
  }

  up(event: StageEvent): void {
    if (!this.from || !this.pressed) return;
    this.move(event);
    const far = Math.hypot(event.screen[0] - this.pressed[0], event.screen[1] - this.pressed[1]);
    // With a finger there is no other tool for choosing what is there already.
    const near = this.snaps && this.wordAt(event.point) ? 0 : undefined; // a free word beside a label is meant
    if (event.touch && far < 12 && this.board.under(event.point, near).length) {
      this.cancel();
      return this.board.select.click(event);
    }
    const words = this.caught();
    if (words.length) return this.make(boxAround(words));
    const box = this.frame();
    const small = Math.min(box.w, box.h);
    if (small >= this.board.px(2) && small > 0) this.make(box);
    else if (event.touch) {
      this.cancel();
      this.board.session.select([]);
    } else if (far > 4)
      this.cancel(); // a line is not a box
    else this.pressed = null; // the first of two corners
  }

  private make(box: Payloads["bbox"]): void {
    this.cancel();
    const { board, viewer } = this;
    const owner = board.classFor("bbox");
    const same = board.shapes.find(
      (s) => s.kind === "bbox" && s.look !== "ghost" && s.name === owner?.name && isSame(s, box),
    );
    if (same) return board.session.select([same.id]);
    const id = board.create("bbox", box);
    if (id && viewer.words?.length === 0) this.onUnread(id);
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
    const color = this.board.classFor("bbox")?.color ?? INK;
    const show = ({ x, y, w, h }: Payloads["bbox"], filled: number) => {
      const [left, top] = toScreen(view, [x, y]);
      const area = [left, top, w * view.scale, h * view.scale] as const;
      ctx.setTransform(size.ratio, 0, 0, size.ratio, 0, 0);
      ctx.globalAlpha = filled;
      ctx.fillStyle = color;
      ctx.fillRect(...area);
      ctx.globalAlpha = 1;
      return area;
    };
    if (!this.from) {
      const word = this.snaps ? this.wordAt(pointer) : undefined;
      if (word) show(boxAround([word]), 0.25);
      else if (!this.board.state.touch) {
        ctx.setTransform(size.ratio, 0, 0, size.ratio, 0, 0);
        crosshair(ctx, toScreen(view, pointer), size);
      }
      return;
    }
    const words = this.caught();
    for (const word of words) show(boxAround([word]), 0.22);
    const [left, top, w1, h1] = show(
      words.length ? boxAround(words) : this.frame(),
      words.length ? 0 : 0.15,
    );
    const area = [left - 1.5, top - 1.5, w1 + 3, h1 + 3] as const; // around the box, not over it
    ctx.strokeStyle = "rgb(255 255 255 / 0.9)";
    ctx.lineWidth = 4;
    ctx.strokeRect(...area);
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.strokeRect(...area);
    if (!words.length || this.reading) return;
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 3]);
    const { x, y, w, h } = this.frame();
    ctx.strokeRect(...toScreen(view, [x, y]), w * view.scale, h * view.scale);
    ctx.setLineDash([]);
  }
}

const around = ([x, y]: Point, by: number): Bounds => ({
  x0: x - by,
  y0: y - by,
  x1: x + by,
  y1: y + by,
});

/** The box around words. */
export function boxAround(words: readonly Word[]): Payloads["bbox"] {
  const { x0, y0, x1, y1 } = words.map((w) => w.box).reduce(union);
  return boxFrom([x0, y0], [x1, y1]);
}

function isSame(shape: Shape, box: Payloads["bbox"]): boolean {
  const other = shape.data as Payloads["bbox"];
  return (["x", "y", "w", "h"] as const).every((k) => Math.abs(other[k] - box[k]) < 0.5);
}
