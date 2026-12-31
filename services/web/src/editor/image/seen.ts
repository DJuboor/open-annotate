/**
 * Which parts of a very large picture somebody has looked at closely, so that nobody has to
 * remember it for a gigapixel.
 *
 * The picture is divided into cells, at most 128 in each direction. One counts once its middle
 * was on the screen for a moment, at a zoom at which people can see what is there. The server
 * keeps a bit for each with the draft of the work, row after row, as base64.
 */
import type { Bounds } from "../canvas/geometry";

/** Pixels of the screen for each of the picture, from which on looking counts as close. */
export const CLOSE = 0.25;
const MOST = 128;
const SMALLEST = 256; // pixels of the picture

export class Seen {
  /** Pixels of the picture on each side of a cell. */
  readonly side: number;
  readonly across: number;
  readonly down: number;
  private readonly bits: Uint8Array<ArrayBuffer>;
  /** Cells with some picture in them. Mosaics have empty corners, where nobody has to look. */
  private readonly filled: Uint8Array;
  private readonly total: number;
  private count = 0;
  /** The part that was on the screen the last time. */
  private before: Bounds | null = null;

  constructor(
    readonly width: number,
    readonly height: number,
    hasPicture: (part: Bounds) => boolean = () => true,
    kept: string | null = null,
  ) {
    let side = SMALLEST;
    while (Math.max(width, height) > side * MOST) side *= 2;
    this.side = side;
    this.across = Math.ceil(width / side);
    this.down = Math.ceil(height / side);
    const cells = this.across * this.down;
    this.filled = Uint8Array.from({ length: cells }, (_, i) => Number(hasPicture(this.part(i))));
    this.total = this.filled.reduce((sum, one) => sum + one, 0);
    this.bits = new Uint8Array(Math.ceil(cells / 8));
    const bytes = Uint8Array.from(kept ? atob(kept) : "", (c) => c.charCodeAt(0));
    if (bytes.length === this.bits.length) this.bits.set(bytes); // or it is of another file
    for (let i = 0; i < cells; i++) if (this.filled[i] && this.has(i)) this.count += 1;
  }

  /** What the server keeps. */
  get text(): string {
    return btoa(String.fromCharCode(...this.bits));
  }

  /** How much of the picture was looked at closely, from 0 to 1. */
  get share(): number {
    return this.total ? this.count / this.total : 1;
  }

  /** The cells with a picture that nobody has looked at yet. */
  *left(): Generator<Bounds> {
    for (let i = 0; i < this.filled.length; i++) if (this.isLeft(i)) yield this.part(i);
  }

  private has = (cell: number): boolean => !!(this.bits[cell >> 3]! & (1 << (cell & 7)));
  private isLeft = (cell: number): boolean => !!this.filled[cell] && !this.has(cell);

  private part(cell: number): Bounds {
    const { side, across } = this;
    const [x, y] = [(cell % across) * side, Math.floor(cell / across) * side];
    return {
      x0: x,
      y0: y,
      x1: Math.min(x + side, this.width),
      y1: Math.min(y + side, this.height),
    };
  }

  /**
   * Called every moment with what is on the screen, or null while that is not close. What was
   * there the last time too counts, so that flying over it does not.
   *
   * @returns Whether anything new was seen.
   */
  look(part: Bounds | null): boolean {
    const { before, side, across, down } = this;
    this.before = part;
    if (!part || !before) return false;
    const x0 = Math.max(part.x0, before.x0);
    const y0 = Math.max(part.y0, before.y0);
    const x1 = Math.min(part.x1, before.x1);
    const y1 = Math.min(part.y1, before.y1);
    let isNew = false;
    for (let row = Math.max(0, Math.floor(y0 / side)); row < down && row * side < y1; row++)
      for (let c = Math.max(0, Math.floor(x0 / side)); c < across && c * side < x1; c++) {
        const cell = row * across + c;
        if (!this.isLeft(cell)) continue;
        const { x0: left, y0: top, x1: right, y1: bottom } = this.part(cell);
        const [x, y] = [(left + right) / 2, (top + bottom) / 2];
        if (x < x0 || x > x1 || y < y0 || y > y1) continue;
        this.bits[cell >> 3]! |= 1 << (cell & 7);
        this.count += 1;
        isNew = true;
      }
    return isNew;
  }

  /**
   * The next part nobody has looked at, as large as the screen shows of the picture: to the right
   * of this one, then in the rows below, and from the top again.
   */
  next(from: Bounds): Bounds | null {
    const [w, h] = [from.x1 - from.x0, from.y1 - from.y0];
    // Rows of the screen, which overlap by a cell so that none falls between two.
    const step = Math.max(this.side, Math.floor((h - this.side) / this.side) * this.side);
    const rowOf = (y: number) => Math.floor(y / step);
    const middle = (from.y0 + from.y1) / 2;
    const start = rowOf(Math.max(0, Math.min(this.height - 1, middle)));
    const rows = Math.ceil(this.height / step);
    let best: { order: number; x: number; row: number } | null = null;
    for (const { x0, x1, y0, y1 } of this.left()) {
      const row = rowOf((y0 + y1) / 2);
      const isBehind = row < start || (row === start && (x0 + x1) / 2 < from.x1);
      const order = row + (isBehind ? rows : 0);
      if (!best || order < best.order || (order === best.order && x0 < best.x))
        best = { order, x: x0, row };
    }
    if (!best) return null;
    const top = (best.row + 0.5) * step - h / 2;
    const left = Math.min(best.x, Math.max(0, this.width - w));
    return { x0: left, y0: top, x1: left + w, y1: top + h };
  }
}
