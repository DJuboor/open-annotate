/**
 * Masks: bitmaps in COCO's compressed run-length encoding. Runs go down the columns, so a
 * Bitmap keeps its pixels column after column too, which makes reading and writing them fast.
 */
import type { Payloads } from "../types";
import type { Bounds, Point } from "./geometry";

type Mask = Payloads["mask"];

/**
 * Lengths of runs, alternating between empty and filled. They are multiplied and not shifted,
 * because shifting ends at 32 bits, and a mosaic has more pixels than that.
 */
export function decodeCounts(text: string): number[] {
  const counts: number[] = [];
  for (let p = 0; p < text.length; ) {
    let value = 0;
    let unit = 1;
    let chunk: number;
    do {
      chunk = text.charCodeAt(p++) - 48;
      value += (chunk & 31) * unit;
      unit *= 32;
    } while (chunk & 32 && p < text.length);
    if (chunk & 16) value -= unit;
    counts.push(counts.length > 2 ? value + counts[counts.length - 2]! : value);
  }
  return counts;
}

export function encodeCounts(counts: number[]): string {
  const codes: string[] = [];
  counts.forEach((count, i) => {
    let value = i > 2 ? count - counts[i - 2]! : count;
    let more: boolean;
    do {
      const rest = Math.floor(value / 32);
      let chunk = value - rest * 32;
      value = rest;
      more = chunk & 16 ? value !== -1 : value !== 0;
      if (more) chunk |= 32;
      codes.push(String.fromCharCode(chunk + 48));
    } while (more);
  });
  return codes.join("");
}

/** Part of a column that is filled: column, first row, end row. */
export type Piece = readonly [x: number, y0: number, y1: number];

/** The filled pieces of a mask, in order. */
export function* pieces(mask: Mask): Generator<Piece> {
  const height = mask.size[0];
  let at = 0;
  const counts = decodeCounts(mask.counts);
  for (let i = 0; i < counts.length; i++) {
    const end = at + counts[i]!;
    if (i % 2) {
      while (at < end) {
        const x = Math.floor(at / height);
        const stop = Math.min(end, (x + 1) * height);
        yield [x, at - x * height, stop - x * height];
        at = stop;
      }
    }
    at = end;
  }
}

/** The mask with these pieces, which come in order. Null when there are none. */
export function maskOf(filled: Iterable<Piece>, width: number, height: number): Mask | null {
  const counts: number[] = [];
  let at = 0;
  for (const [x, y0, y1] of filled) {
    const from = x * height + y0;
    const end = x * height + y1;
    // A piece that starts where the last one ended belongs to the same run.
    if (from === at && counts.length) counts[counts.length - 1]! += end - from;
    else counts.push(from - at, end - from);
    at = end;
  }
  if (!counts.length) return null;
  if (at < width * height) counts.push(width * height - at);
  return { size: [height, width], counts: encodeCounts(counts) };
}

/** Where a mask is, and how many pixels it has. */
export function measure(mask: Mask): { bounds: Bounds; area: number } {
  const bounds = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
  let area = 0;
  for (const [x, y0, y1] of pieces(mask)) {
    area += y1 - y0;
    if (x < bounds.x0) bounds.x0 = x;
    if (x + 1 > bounds.x1) bounds.x1 = x + 1;
    if (y0 < bounds.y0) bounds.y0 = y0;
    if (y1 > bounds.y1) bounds.y1 = y1;
  }
  return { bounds, area };
}

/**
 * The outline of a mask along the edges of its pixels, as closed rings that are filled with the
 * even-odd rule. Exact at any zoom, and much smaller than a picture.
 */
export function outlineOf(mask: Mask): Point[][] {
  const rows = mask.size[0] + 1;
  // From each corner of the outline, where it goes on. Going along an edge, filled is right.
  const next = new Map<number, number[]>();
  const edge = (x0: number, y0: number, x1: number, y1: number) => {
    const from = x0 * rows + y0;
    const others = next.get(from);
    if (others) others.push(x1 * rows + y1);
    else next.set(from, [x1 * rows + y1]);
  };
  // Between two columns there is an edge wherever exactly one of them is filled.
  const between = (x: number, left: number[], right: number[]) => {
    let l = 0;
    let r = 0;
    let start = 0;
    while (l < left.length || r < right.length) {
      const y = Math.min(left[l] ?? Infinity, right[r] ?? Infinity);
      if (l % 2 !== r % 2 && y > start) {
        if (l % 2) edge(x, start, x, y);
        else edge(x, y, x, start);
      }
      while (left[l] === y) l++;
      while (right[r] === y) r++;
      start = y;
    }
  };
  let column = -1;
  let previous: number[] = [];
  let current: number[] = [];
  const close = (upTo: number) => {
    if (column < 0) return;
    between(column, previous, current);
    if (upTo > column + 1) between(column + 1, current, []);
    previous = upTo > column + 1 ? [] : current;
    current = [];
  };
  for (const [x, y0, y1] of pieces(mask)) {
    if (x !== column) {
      close(x);
      column = x;
    }
    edge(x, y0, x + 1, y0);
    edge(x + 1, y1, x, y1);
    current.push(y0, y1);
  }
  close(Infinity);

  const rings: Point[][] = [];
  for (const start of next.keys()) {
    while (next.get(start)?.length) {
      const ring: Point[] = [];
      let at = start;
      do {
        const to = next.get(at)!.pop()!;
        const x = Math.floor(at / rows);
        const y = at - x * rows;
        const [a, b] = [ring.at(-2), ring.at(-1)];
        // Three corners on one line: the one in the middle is not needed.
        if (a && b && ((a[0] === b[0] && b[0] === x) || (a[1] === b[1] && b[1] === y))) ring.pop();
        ring.push([x, y]);
        at = to;
      } while (at !== start);
      const [a, b, c] = [ring.at(-1)!, ring[0]!, ring[1]!];
      if ((a[0] === b[0] && b[0] === c[0]) || (a[1] === b[1] && b[1] === c[1])) ring.shift();
      rings.push(ring);
    }
  }
  return rings;
}

/** A mask as pixels, to paint on. */
export class Bitmap {
  readonly data: Uint8Array;
  /** The pixels that can be filled, in the same order. Without it all of them can. */
  allowed: Uint8Array | null = null;
  /** The pixels that belong to something else, in the same order. */
  taken: Uint8Array | null = null;

  /** Of a very large picture it is only a part, which begins at `left` and `top`. */
  constructor(
    readonly width: number,
    readonly height: number,
    readonly left = 0,
    readonly top = 0,
  ) {
    this.data = new Uint8Array(width * height);
  }

  static from(mask: Mask): Bitmap {
    const [height, width] = mask.size;
    const bitmap = new Bitmap(width, height);
    bitmap.put(mask, 1);
    return bitmap;
  }

  /** Fills or empties every pixel that is filled in a mask of the whole picture. */
  put(mask: Mask, value: 0 | 1): void {
    const { width, height, left, top } = this;
    for (const [x, y0, y1] of pieces(mask)) {
      if (x < left || x >= left + width) continue;
      const column = (x - left) * height - top;
      const [from, end] = [Math.max(y0, top), Math.min(y1, top + height)];
      if (end > from) this.data.fill(value, column + from, column + end);
    }
  }

  /** Returns null when nothing is filled, because an empty mask is not a label. */
  toMask(): Mask | null {
    return maskOf(this.pieces(), this.width, this.height);
  }

  /** What is filled, moved by a distance. */
  *pieces(dx = 0, dy = 0): Generator<Piece> {
    const { data, width, height } = this;
    for (let x = 0; x < width; x++) {
      const stop = (x + 1) * height;
      let at = data.indexOf(1, x * height);
      if (at < 0) return;
      while (at >= 0 && at < stop) {
        const found = data.indexOf(0, at);
        const end = found < 0 || found > stop ? stop : found;
        yield [x + dx, at - x * height + dy, end - x * height + dy];
        at = data.indexOf(1, end);
        if (at < 0) return;
      }
      if (at >= stop) x = Math.floor(at / height) - 1;
    }
  }

  /** Fills rows y0 to y1 of a column. Both can be fractions: a pixel counts by its center. */
  private column(x: number, y0: number, y1: number, value: 0 | 1): void {
    if (x < 0 || x >= this.width) return;
    const from = x * this.height + Math.max(0, Math.ceil(y0 - 0.5));
    const to = x * this.height + Math.min(this.height, Math.ceil(y1 - 0.5));
    if (to <= from) return;
    const { allowed, taken, data } = this;
    if (!value || (!allowed && !taken)) data.fill(value, from, to);
    else for (let i = from; i < to; i++) if ((!allowed || allowed[i]) && !taken?.[i]) data[i] = 1;
  }

  /**
   * Paints a line with a round brush. Returns what it touched.
   *
   * @param tall How much higher than wide a pixel is.
   */
  stroke(from: Point, to: Point, radius: number, value: 0 | 1, tall = 1): Bounds {
    const [ax, bx, ay, by] = [from[0], to[0], from[1] * tall, to[1] * tall];
    const length = Math.hypot(bx - ax, by - ay);
    const nx = length ? (-(by - ay) / length) * radius : 0;
    const ny = length ? ((bx - ax) / length) * radius : 0;
    const x0 = Math.max(0, Math.floor(Math.min(ax, bx) - radius));
    const x1 = Math.min(this.width, Math.ceil(Math.max(ax, bx) + radius));
    for (let x = x0; x < x1; x++) {
      const cx = x + 0.5;
      let low = Infinity;
      let high = -Infinity;
      // The two round ends ...
      for (const [px, py] of [
        [ax, ay],
        [bx, by],
      ] as const) {
        const reach = radius * radius - (cx - px) * (cx - px);
        if (reach < 0) continue;
        const half = Math.sqrt(reach);
        low = Math.min(low, py - half);
        high = Math.max(high, py + half);
      }
      // ... and the two straight sides between them.
      for (const side of [-1, 1]) {
        const sx = ax + side * nx;
        const t = bx === ax ? -1 : (cx - sx) / (bx - ax);
        if (t < 0 || t > 1) continue;
        const y = ay + side * ny + t * (by - ay);
        low = Math.min(low, y);
        high = Math.max(high, y);
      }
      if (high > low) this.column(x, low / tall, high / tall, value);
    }
    const [top, bottom] = [Math.min(ay, by) - radius, Math.max(ay, by) + radius];
    return { x0, y0: top / tall, x1, y1: bottom / tall };
  }

  /** Fills an area between rings with the even-odd rule. */
  fill(rings: readonly (readonly (readonly [number, number])[])[], value: 0 | 1): void {
    let x0 = Infinity;
    let x1 = -Infinity;
    for (const ring of rings) {
      for (const [x] of ring) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
      }
    }
    for (let x = Math.max(0, Math.floor(x0)); x < Math.min(this.width, Math.ceil(x1)); x++) {
      const cx = x + 0.5;
      const crossings: number[] = [];
      for (const ring of rings) {
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
          const [ax, ay] = ring[j]!;
          const [bx, by] = ring[i]!;
          if (ax <= cx !== bx <= cx) crossings.push(ay + ((cx - ax) / (bx - ax)) * (by - ay));
        }
      }
      crossings.sort((a, b) => a - b);
      for (let i = 0; i + 1 < crossings.length; i += 2)
        this.column(x, crossings[i]!, crossings[i + 1]!, value);
    }
  }
}

/** A mask of the whole picture, in which one part is now as in a bitmap. */
export function withPart(mask: Mask | null, part: Bitmap, width: number, height: number) {
  const { left, top } = part;
  const [right, bottom] = [left + part.width, top + part.height];
  const all: Piece[] = [...part.pieces(left, top)];
  for (const [x, y0, y1] of mask ? pieces(mask) : []) {
    if (x < left || x >= right) {
      all.push([x, y0, y1]);
      continue;
    }
    if (y0 < top) all.push([x, y0, Math.min(y1, top)]);
    if (y1 > bottom) all.push([x, Math.max(y0, bottom), y1]);
  }
  return maskOf(
    all.sort((a, b) => a[0] - b[0] || a[1] - b[1]),
    width,
    height,
  );
}

/** A mask after moving it by whole pixels. What leaves the picture is cut off. */
export function moveMask(mask: Mask, dx: number, dy: number): Mask | null {
  const [height, width] = mask.size;
  const [mx, my] = [Math.round(dx), Math.round(dy)];
  const moved = function* (): Generator<Piece> {
    for (const [x, y0, y1] of pieces(mask)) {
      const from = Math.max(0, y0 + my);
      const end = Math.min(height, y1 + my);
      if (x + mx >= 0 && x + mx < width && end > from) yield [x + mx, from, end];
    }
  };
  return maskOf(moved(), width, height);
}
