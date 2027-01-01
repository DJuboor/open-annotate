/**
 * Similar values: a click marks everything of nearly the same gray that hangs together with it.
 * Pulling limits it to a circle, for what touches something as gray as itself.
 */
import type { Board, Tool } from "../canvas/board";
import { toPolygon } from "../canvas/convert";
import { drawMarked, type View } from "../canvas/draw";
import type { Point, Shape } from "../canvas/geometry";
import { Bitmap, maskOf } from "../canvas/mask";
import type { StageEvent, StageSize } from "../canvas/stage";
import type { Payloads } from "../types";
import { piecesIn } from "./between";
import type { Slice } from "./copy";
import type { Viewer } from "./viewer";
import { opened, tidied } from "./walk";

const AROUND = 2; // pixels at each side of a click that say what is looked for
const PULLED = 6; // pixels of the screen, from which on it was no click
const BLUR = 2; // pixels at each side that are mixed, twice, so that noise does not stop it

export class GrowTool implements Tool {
  readonly makes = ["mask", "polygon"] as const;
  readonly cursor = "crosshair";
  readonly busy = false;
  private pressed: { event: StageEvent; low: number; high: number } | null = null;
  /** How far it may go, in pixels of the picture. */
  private reach = Infinity;
  private found: Payloads["mask"] | null = null;
  /** The slice with its noise taken off, so that single pixels do not stop it. */
  private soft: { of: Slice; values: Float32Array } | null = null;

  constructor(
    private readonly board: Board,
    /** The scan whose values count: the one that is pointed at. */
    private readonly seen: () => Viewer,
    /** The slice that is on the screen. */
    private readonly at: () => number,
  ) {}

  get hint(): string {
    return this.board.state.touch
      ? "Tap something of one gray, or pull to its edge"
      : "Click something of one gray, or pull to its edge. Alt takes away";
  }

  private get viewer(): Viewer {
    return this.seen();
  }

  private values(): Float32Array | null {
    const slice = this.viewer.numbersOn(this.at());
    if (!slice || this.viewer.header.color) return null;
    if (this.soft?.of === slice) return this.soft.values;
    const { width, height } = this.viewer.grid;
    let values = Float32Array.from(slice);
    for (let turn = 0; turn < 2; turn++) values = mixed(values, width, height);
    this.soft = { of: slice, values };
    return values;
  }

  down(event: StageEvent): void {
    const values = this.values();
    const { slope } = this.viewer.header;
    const { width, height } = this.viewer.grid;
    const [x, y] = event.point.map(Math.floor) as unknown as Point;
    if (!values || x < 0 || y < 0 || x >= width || y >= height) return;
    const near: number[] = [];
    for (let r = Math.max(0, y - AROUND); r <= Math.min(height - 1, y + AROUND); r++)
      for (let c = Math.max(0, x - AROUND); c <= Math.min(width - 1, x + AROUND); c++)
        near.push(values[r * width + c]!);
    const mean = near.reduce((a, b) => a + b, 0) / near.length;
    const sd = Math.sqrt(near.reduce((a, b) => a + (b - mean) ** 2, 0) / near.length);
    const seen = this.viewer.state.shades.width / Math.abs(slope || 1);
    const off = Math.max(2.5 * sd, seen * 0.06);
    // Where somebody said which values count, those do.
    const { range } = this.viewer.state;
    const { intercept } = this.viewer.header;
    const [low, high] = range
      ? range.map((v) => (v - intercept) / slope).sort((a, b) => a - b)
      : [mean - off, mean + off];
    this.pressed = { event, low: low!, high: high! };
    this.reach = Infinity;
    this.grow();
  }

  move(event: StageEvent, held: boolean): void {
    if (!held || !this.pressed) return;
    const { screen, point } = this.pressed.event;
    const pulled = Math.hypot(event.screen[0] - screen[0], event.screen[1] - screen[1]);
    const tall = this.board.stage.tall;
    this.reach =
      pulled < PULLED
        ? Infinity
        : Math.hypot(event.point[0] - point[0], (event.point[1] - point[1]) * tall);
    this.grow();
  }

  private grow(): void {
    const { width, height } = this.viewer.grid;
    const values = this.values();
    if (!values || !this.pressed) return;
    const { low, high, event } = this.pressed;
    const { reach } = this;
    const { tall } = this.board.stage;
    const [x, y] = event.point.map(Math.floor) as unknown as Point;
    const start = y * width + x;
    const like = Uint8Array.from(values, (v, i) => {
      if (v < low || v > high) return 0;
      if (reach === Infinity) return 1;
      return Math.hypot((i % width) - x, (Math.floor(i / width) - y) * tall) <= reach ? 1 : 0;
    });
    const seed = new Uint8Array(like.length);
    seed[start] = 1;
    // Only what hangs together with the point, without thin threads and without holes.
    const near = tidied(like, seed, width, height);
    const filled = tidied(opened(near, width, height), near, width, height);
    const isLost = !filled[start];
    this.found = maskOf(
      piecesIn((i) => (isLost ? near : filled)[i] === 1, { x0: 0, y0: 0, width, height }),
      width,
      height,
    );
    this.board.stage.redraw("overlay");
  }

  up(event: StageEvent): void {
    const { board, found } = this;
    this.pressed = null;
    this.found = null;
    if (!found) return;
    const [chosen, more] = board.selected;
    const target = chosen && !more && chosen.kind === "mask" ? chosen : null;
    if (target?.kind === "mask") {
      const bitmap = Bitmap.from(target.data);
      bitmap.put(found, event.alt ? 0 : 1);
      board.apply(new Map([[target.id, bitmap.toMask()]]));
    } else if (!event.alt) {
      if (board.classFor("mask")) board.create("mask", found);
      else {
        const outline = toPolygon({ kind: "mask", data: found }, 0.7);
        if (outline) board.create("polygon", outline);
      }
    }
  }

  cancel(): void {
    this.pressed = null;
    this.found = null;
  }

  release(): void {
    this.cancel();
  }

  paint(ctx: CanvasRenderingContext2D, view: View, size: StageSize): void {
    if (!this.found) return;
    const color = this.board.classFor("mask", "polygon")?.color ?? "#808080";
    const shape = { id: "", kind: "mask", data: this.found, color, name: "" } as Shape;
    drawMarked(ctx, shape, view, size.ratio, { selected: true, fill: 0.35 });
  }
}

/** The mean of the pixels around each one, along the rows and then along the columns. */
function mixed(values: Float32Array, width: number, height: number): Float32Array<ArrayBuffer> {
  const along = (from: Float32Array, step: number, n: number, starts: number, by: number) => {
    const out = new Float32Array(from.length);
    for (let line = 0; line < starts; line++) {
      const start = line * by;
      const at = (i: number) => from[start + Math.max(0, Math.min(n - 1, i)) * step]!;
      let sum = 0;
      for (let i = -BLUR; i <= BLUR; i++) sum += at(i);
      for (let i = 0; i < n; i++) {
        out[start + i * step] = sum / (2 * BLUR + 1);
        sum += at(i + BLUR + 1) - at(i - BLUR);
      }
    }
    return out;
  };
  return along(along(values, 1, width, height, width), width, height, width, 1);
}
