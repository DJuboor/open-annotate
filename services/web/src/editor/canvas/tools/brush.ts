/**
 * Masks: painting with a round brush. Strokes go to the selected mask. When none is, they go on
 * with the one they begin on, or else make a new one. Each stroke is one step to undo.
 */
import type { Payloads } from "../../types";
import type { Board, Buttons, Tool } from "../board";
import { inPicture, toScreen, type View, visiblePart } from "../draw";
import { type Bounds, clamp, type Point, type Shape, within } from "../geometry";
import { Bitmap, withPart } from "../mask";
import type { StageEvent, StageSize } from "../stage";

const TILE = 512;
/** Pixels of a picture that fit into memory. Of a larger one, only what is on the screen does. */
const MOST = 100_000_000;

/** A mask being painted: its pixels, and pictures of them to show while painting. */
class Sheet {
  private readonly bitmap: Bitmap;
  private readonly tiles = new Map<number, CanvasRenderingContext2D>();
  private readonly color: [number, number, number];

  constructor(
    /** The mask as the label has it. When that changes elsewhere, this sheet is out of date. */
    public data: Payloads["mask"] | null,
    private readonly width: number,
    private readonly height: number,
    /** The part of the picture that can be painted on, in whole pixels. */
    readonly part: Bounds,
    color: string,
  ) {
    this.bitmap = new Bitmap(part.x1 - part.x0, part.y1 - part.y0, part.x0, part.y0);
    if (data) this.bitmap.put(data, 1);
    this.color = [1, 3, 5].map((i) =>
      Number.parseInt(color.slice(i, i + 2), 16),
    ) as typeof this.color;
    if (data) this.show({ x0: 0, y0: 0, x1: this.bitmap.width, y1: this.bitmap.height });
  }

  stroke([ax, ay]: Point, [bx, by]: Point, radius: number, value: 0 | 1, tall: number): void {
    const { x0, y0 } = this.part;
    this.show(this.bitmap.stroke([ax - x0, ay - y0], [bx - x0, by - y0], radius, value, tall));
  }

  /**
   * The next stroke fills only allowed pixels, and none of these masks.
   *
   * @param allowed Of the whole picture. A slice of a scan always fits.
   */
  limitTo(allowed: Uint8Array | null, masks: readonly Payloads["mask"][]): void {
    const { width, height, left, top } = this.bitmap;
    this.bitmap.allowed = allowed;
    this.bitmap.taken = null;
    if (!masks.length) return;
    const taken = new Bitmap(width, height, left, top);
    for (const mask of masks) taken.put(mask, 1);
    this.bitmap.taken = taken.data;
  }

  toMask(): Payloads["mask"] | null {
    const isAll = this.bitmap.width === this.width && this.bitmap.height === this.height;
    return isAll ? this.bitmap.toMask() : withPart(this.data, this.bitmap, this.width, this.height);
  }

  /** Brings the pictures up to date with the pixels in an area of the bitmap. */
  private show(area: Bounds): void {
    const { width, height, data } = this.bitmap;
    const x0 = Math.max(0, Math.floor(area.x0));
    const y0 = Math.max(0, Math.floor(area.y0));
    const x1 = Math.min(width, Math.ceil(area.x1));
    const y1 = Math.min(height, Math.ceil(area.y1));
    const [r, g, b] = this.color;
    for (let ty = Math.floor(y0 / TILE); ty * TILE < y1; ty++) {
      for (let tx = Math.floor(x0 / TILE); tx * TILE < x1; tx++) {
        const [left, top] = [Math.max(x0, tx * TILE), Math.max(y0, ty * TILE)];
        const w = Math.min(x1, (tx + 1) * TILE) - left;
        const h = Math.min(y1, (ty + 1) * TILE) - top;
        if (w <= 0 || h <= 0) continue;
        const pixels = new Uint32Array(w * h);
        const filled = (0xff << 24) | (b << 16) | (g << 8) | r;
        let any = false;
        for (let x = 0; x < w; x++) {
          const column = (left + x) * height + top;
          for (let y = 0; y < h; y++) {
            if (data[column + y]) {
              pixels[y * w + x] = filled;
              any = true;
            }
          }
        }
        const key = ty * 4096 + tx;
        let tile = this.tiles.get(key);
        if (!tile) {
          if (!any) continue;
          const canvas = document.createElement("canvas");
          canvas.width = canvas.height = TILE;
          tile = canvas.getContext("2d")!;
          this.tiles.set(key, tile);
        }
        const image = new ImageData(new Uint8ClampedArray(pixels.buffer), w, h);
        tile.putImageData(image, left - tx * TILE, top - ty * TILE);
      }
    }
  }

  draw(ctx: CanvasRenderingContext2D, view: View, ratio: number, strength: number): void {
    inPicture(ctx, view, ratio);
    ctx.translate(this.part.x0, this.part.y0);
    ctx.imageSmoothingEnabled = view.scale * ratio < 2;
    ctx.globalAlpha = strength;
    for (const [key, { canvas }] of this.tiles)
      ctx.drawImage(canvas, (key % 4096) * TILE, Math.floor(key / 4096) * TILE);
    ctx.globalAlpha = 1;
  }
}

export class BrushTool implements Tool {
  readonly makes = ["mask"] as const;
  readonly cursor = "none";
  readonly usesRight = true;
  private id: string | null = null;
  private sheet: Sheet | null = null;
  private last: Point | null = null;
  private erasing = false;

  constructor(private readonly board: Board) {}

  readonly busy = false;

  get buttons(): Buttons {
    return this.target() || this.board.goingOn("mask") ? { finish: "Next one" } : {};
  }

  get hint(): string {
    if (!this.paintable()) return "Zoom in to paint. So much of this picture is too large for it";
    const more = this.board.goingOn("mask");
    const name = more && this.board.session.nameOf(more.class_id);
    if (this.board.state.touch)
      return name ? `Paint ${name} here too` : this.target() ? "" : "Paint over one thing";
    if (name) return `Paint ${name} on this slice too. Enter starts another one`;
    return this.target()
      ? "Paint to add, hold Alt to erase. Enter starts the next one. [ and ] change the size"
      : "Paint over one thing. Hold Alt to erase. [ and ] change the size";
  }

  /** The selected mask, or null for a new one. */
  private target(): string | null {
    const [chosen, more] = this.board.selected;
    return chosen?.kind === "mask" && !more ? chosen.id : null;
  }

  get goesOn(): string | null {
    return this.target() ?? this.board.goingOn("mask")?.id ?? null;
  }

  /** A stroke that begins on a mask of the chosen class goes on with it. The eraser takes any. */
  private goOnWith(masks: readonly Shape[]): void {
    const { labels, activeClass } = this.board.session.state;
    const own = masks.find((s) => labels.get(s.id)?.class_id === activeClass);
    const mask = own ?? (this.erasing ? masks[0] : undefined);
    if (mask) this.board.session.select([mask.id]);
  }

  /** The part of the picture that a stroke can reach: all of it, unless it is very large. */
  private paintable(): Bounds | null {
    const { stage } = this.board;
    const [width, height] = [Math.ceil(stage.width), Math.ceil(stage.height)];
    if (width * height <= MOST) return { x0: 0, y0: 0, x1: width, y1: height };
    const { clientWidth, clientHeight } = stage.host;
    const seen = visiblePart(stage.view, clientWidth, clientHeight);
    const part = {
      x0: clamp(Math.floor(seen.x0), 0, width),
      y0: clamp(Math.floor(seen.y0), 0, height),
      x1: clamp(Math.ceil(seen.x1), 0, width),
      y1: clamp(Math.ceil(seen.y1), 0, height),
    };
    return (part.x1 - part.x0) * (part.y1 - part.y0) <= MOST ? part : null;
  }

  /** Gets the pixels of the target ready. Undo may have changed it since the last stroke. */
  private open(): Sheet | null {
    const { board } = this;
    const id = this.target();
    const shape = id ? board.shape(id) : undefined;
    const data = shape?.kind === "mask" ? shape.data : null;
    const color = shape?.color ?? board.classFor("mask")?.color;
    const part = this.paintable();
    if (!color || !part) {
      this.sheet = null;
      return null;
    }
    const { sheet } = this;
    if (!sheet || this.id !== id || sheet.data !== data || !within(part, sheet.part)) {
      const { width, height } = board.stage;
      this.sheet = new Sheet(data, Math.ceil(width), Math.ceil(height), part, color);
      this.id = id;
    }
    return this.sheet;
  }

  private get radius(): number {
    return this.board.px(this.board.state.brush.size / 2);
  }

  down(event: StageEvent): void {
    const { board } = this;
    this.erasing = event.alt || event.right || board.state.brush.erase;
    const under = board.under(event.point).filter((s) => s.kind === "mask");
    if (!this.goesOn) this.goOnWith(under);
    if (!this.open()) return;
    if (this.id) board.take([this.id]);
    // Other masks keep their pixels, unless the stroke begins on one: then it is meant to cover it.
    const others = board.shapes.flatMap((s) =>
      s.kind === "mask" && s.id !== this.id && s.look !== "ghost" && !under.includes(s)
        ? [s.data]
        : [],
    );
    this.sheet?.limitTo(board.allowed?.() ?? null, board.state.brush.protect ? others : []);
    const from = this.last;
    // Shift+click paints a straight line from where the last stroke ended.
    this.last = event.point;
    this.stroke(event.shift && from ? from : event.point, event.point);
  }

  move(event: StageEvent, held: boolean): void {
    if (!held || !this.sheet || !this.last) return;
    for (const point of event.trail) {
      this.stroke(this.last, point);
      this.last = point;
    }
  }

  private stroke(from: Point, to: Point): void {
    if (!this.sheet) return;
    const { tall } = this.board.stage;
    this.sheet.stroke(from, to, this.radius, this.erasing ? 0 : 1, tall);
  }

  up(): void {
    const { board, sheet } = this;
    if (!sheet) return;
    const mask = sheet.toMask();
    if (this.id) {
      const id = this.id;
      board.apply(new Map([[id, mask]]));
      if (!mask) this.sheet = null;
    } else if (mask) {
      this.id = board.create("mask", mask);
    } else this.sheet = null;
    // The label keeps exactly this data unless it goes through a video track.
    if (this.sheet && this.id) {
      const shape = board.shape(this.id);
      this.sheet.data = shape?.kind === "mask" ? shape.data : null;
    }
    board.take([]);
  }

  release(): void {
    this.cancel();
  }

  /** The next stroke starts a new mask. */
  finish(): void {
    this.board.session.select([]);
    this.sheet = null;
    this.id = null;
  }

  cancel(): void {
    this.sheet = null;
    this.id = null;
    this.last = null;
    this.board.take([]);
  }

  paint(ctx: CanvasRenderingContext2D, view: View, size: StageSize): void {
    const { board } = this;
    if (this.sheet && (board.taken.size > 0 || !this.id))
      this.sheet.draw(ctx, view, size.ratio, Math.min(1, board.state.look.fill * 3 + 0.15));
    if (!board.pointer) return;
    const [x, y] = toScreen(view, board.pointer);
    ctx.setTransform(size.ratio, 0, 0, size.ratio, 0, 0);
    ctx.beginPath();
    ctx.arc(x, y, board.state.brush.size / 2, 0, 7);
    ctx.strokeStyle = "rgb(0 0 0 / 0.55)";
    ctx.lineWidth = 3;
    ctx.stroke();
    ctx.strokeStyle = "#fff";
    ctx.lineWidth = 1.5;
    if (board.state.brush.erase) ctx.setLineDash([4, 3]);
    ctx.stroke();
    ctx.setLineDash([]);
  }
}
