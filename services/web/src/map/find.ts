/**
 * Which points are where: under the pointer, in a box, in an outline somebody drew.
 *
 * The points are sorted into the cells of a grid once. What an outline encloses is then decided for
 * whole cells, and only the points of cells that the outline runs through are looked at one by one.
 */
import { type Bits, bitsOf, has } from "./bits";
import type { Box, Point } from "./camera";

/** What the API says about the points of a map. */
export interface MapPoints {
  readonly count: number;
  /** x and y of every point, 0 to 65535 over the whole width and the whole height. */
  readonly places: Uint16Array<ArrayBuffer>;
  /** How many times wider than high the map is. */
  readonly aspect: number;
  /** When it takes the place of another map with some of the same items: where each was there. */
  readonly crossed?: Crossed;
}

/** What two maps have in common. */
export interface Crossed {
  readonly from: MapPoints;
  /** For each point of the new map the number that it had on the old one, or -1. */
  readonly origins: Int32Array;
}

export const FULL = 65535;

export class Finder {
  /** Cells are 2 ** shift steps wide and high, and there are `side` of them each way. */
  private readonly shift: number;
  private readonly side: number;
  /** The points, cell by cell, and where each cell starts in there. */
  private readonly order: Uint32Array;
  private readonly start: Uint32Array;

  /** @param shown Only these can be found. */
  constructor(
    private readonly points: MapPoints,
    shown: Bits | null = null,
  ) {
    const { count, places } = points;
    const power = Math.min(9, Math.max(2, Math.round(Math.log2(Math.max(count, 1) / 4) / 2)));
    this.shift = 16 - power;
    this.side = 2 ** power;
    const cellOf = (n: number) =>
      ((places[2 * n + 1]! >> this.shift) << power) | (places[2 * n]! >> this.shift);
    const start = new Uint32Array(this.side * this.side + 1);
    for (let n = 0; n < count; n++) if (!shown || has(shown, n)) start[cellOf(n) + 1]! += 1;
    for (let i = 1; i < start.length; i++) start[i]! += start[i - 1] ?? 0;
    const next = start.slice();
    const order = new Uint32Array(start.at(-1)!);
    for (let n = 0; n < count; n++) {
      if (shown && !has(shown, n)) continue;
      const cell = cellOf(n);
      order[next[cell]!] = n;
      next[cell]! += 1;
    }
    this.start = start;
    this.order = order;
  }

  /** How many points can be found. */
  get count(): number {
    return this.order.length;
  }

  /** Where a point is, with the width of the map as 1. */
  readonly at = (n: number): Point => {
    const { places, aspect } = this.points;
    return [places[2 * n]! / FULL, places[2 * n + 1]! / FULL / aspect];
  };

  /**
   * The point closest to a place, if one is within the radius.
   *
   * @param isElsewhere Points that people see somewhere else, see Gallery.
   */
  nearest(
    [x, y]: Point,
    radius: number,
    isElsewhere: (n: number) => boolean = () => false,
  ): number | null {
    let best: number | null = null;
    let least = radius * radius;
    this.cells({ x0: x - radius, y0: y - radius, x1: x + radius, y1: y + radius }, (from, to) => {
      for (let i = from; i < to; i++) {
        const n = this.order[i]!;
        const [px, py] = this.at(n);
        const distance = (px - x) ** 2 + (py - y) ** 2;
        if (distance > least || (distance === least && best !== null)) continue;
        if (isElsewhere(n)) continue;
        least = distance;
        best = n;
      }
    });
    return best;
  }

  /** About how many points are in a box: those of all cells that it touches. */
  countIn(box: Box): number {
    let count = 0;
    this.cells(box, (from, to) => {
      count += to - from;
    });
    return count;
  }

  inBox(box: Box): number[] {
    const found: number[] = [];
    this.cells(box, (from, to) => {
      for (let i = from; i < to; i++) {
        const n = this.order[i]!;
        const [x, y] = this.at(n);
        if (x >= box.x0 && x <= box.x1 && y >= box.y0 && y <= box.y1) found.push(n);
      }
    });
    return found;
  }

  /**
   * The points in an outline, whose end is joined to its start. A point on the line counts, and so
   * does what the outline goes around twice.
   *
   * @param elsewhere Where people see some of the points instead, see Gallery.
   */
  inOutline(outline: readonly Point[], elsewhere: Iterable<[number, Point]> = []): Bits {
    const { side, shift, start, order } = this;
    const { places, aspect } = this.points;
    const bits = bitsOf(this.points.count);
    if (outline.length < 3) return bits;
    const take = (from: number, to: number) => {
      for (let i = from; i < to; i++) bits[order[i]! >> 3]! |= 1 << (order[i]! & 7);
    };
    // In steps of the places, which are whole numbers.
    const edges = outline.map((point, i): Edge => {
      const [bx, by] = outline[(i + 1) % outline.length]!;
      return [point[0] * FULL, point[1] * FULL * aspect, bx * FULL, by * FULL * aspect];
    });
    const crossed = new Uint8Array(side);
    for (let row = 0; row < side; row++) {
      const top = row << shift;
      const bottom = top + (1 << shift) - 1;
      const near = edges.filter(
        ([, ay, , by]) => Math.min(ay, by) <= bottom && Math.max(ay, by) >= top,
      );
      if (!near.length) continue;
      const lines = Float64Array.from(near.flat());
      crossed.fill(0);
      for (const [ax, ay, bx, by] of near) {
        // The part of the edge within this row, a step wider to be safe from rounding.
        const xAt = (y: number) => ax + ((bx - ax) * (y - ay)) / (by - ay);
        const [low, high] = ay < by ? [ay, by] : [by, ay];
        const x0 = low >= top || ay === by ? (ay < by ? ax : bx) : xAt(top);
        const x1 = high <= bottom || ay === by ? (ay < by ? bx : ax) : xAt(bottom);
        const first = Math.max(0, (Math.min(x0, x1) - 1) >> shift);
        const last = Math.min(side - 1, (Math.max(x0, x1) + 1) >> shift);
        for (let column = first; column <= last; column++) crossed[column] = 1;
      }
      for (let column = 0; column < side; ) {
        const cell = row * side + column;
        if (crossed[column]) {
          for (let i = start[cell]!; i < start[cell + 1]!; i++) {
            const n = order[i]!;
            if (isInside(places[2 * n]!, places[2 * n + 1]!, lines)) take(i, i + 1);
          }
          column += 1;
          continue;
        }
        let end = column;
        while (end < side && !crossed[end]) end += 1;
        const from = start[cell]!;
        const to = start[row * side + end]!;
        if (from < to && isInside((column + 0.5) * 2 ** shift, top, lines)) take(from, to);
        column = end;
      }
    }
    const all = Float64Array.from(edges.flat());
    for (const [n, [x, y]] of elsewhere) {
      const isIn = isInside(x * FULL, y * FULL * aspect, all);
      if (isIn !== has(bits, n)) bits[n >> 3]! ^= 1 << (n & 7);
    }
    return bits;
  }

  /** Calls back with the parts of `order` that hold the cells a box touches, one part for each row. */
  private cells(box: Box, each: (from: number, to: number) => void): void {
    const { aspect } = this.points;
    const cell = (share: number) =>
      Math.max(0, Math.min(this.side - 1, Math.floor((share * FULL) / 2 ** this.shift)));
    if (box.x1 < 0 || box.y1 < 0 || box.x0 > 1 || box.y0 * aspect > 1) return;
    const [left, right] = [cell(box.x0), cell(box.x1)];
    for (let row = cell(box.y0 * aspect); row <= cell(box.y1 * aspect); row++) {
      const from = this.start[row * this.side + left]!;
      const to = this.start[row * this.side + right + 1]!;
      if (from < to) each(from, to);
    }
  }
}

type Edge = readonly [ax: number, ay: number, bx: number, by: number];

/** @param lines The edges at this height, one after the other. */
function isInside(x: number, y: number, lines: Float64Array): boolean {
  let turns = 0;
  for (let i = 0; i < lines.length; i += 4) {
    const ay = lines[i + 1]!;
    const by = lines[i + 3]!;
    if (ay > y ? by > y : by < y) continue;
    const ax = lines[i]!;
    const bx = lines[i + 2]!;
    const side = (bx - ax) * (y - ay) - (x - ax) * (by - ay);
    if (side === 0 && x >= Math.min(ax, bx) && x <= Math.max(ax, bx)) return true;
    if (ay <= y) {
      if (by > y && side < 0) turns += 1;
    } else if (by <= y && side > 0) turns -= 1;
  }
  return turns !== 0;
}
