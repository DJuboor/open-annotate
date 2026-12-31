/** Where the pictures of a wall are: a head for each slice, and below it rows of equal height. */
import type { Slice } from "./slices";

/** The height of a head, in pixels. */
export const HEAD = 56;

type Row = { isHead: true; slice: Slice } | { isHead: false; from: number; to: number };

/** Only where each slice begins is kept, however many rows there are. */
export class Rows {
  readonly count: number;
  /** How high all of them are together. */
  readonly total: number;
  private readonly starts: number[] = [];

  constructor(
    readonly slices: Slice[],
    private readonly columns: number,
    /** Of a row of pictures, with the gap below it. */
    readonly height: number,
    private readonly hasHeads: boolean,
  ) {
    let rows = 0;
    for (const { from, to } of slices) {
      this.starts.push(rows);
      rows += Math.ceil((to - from) / columns) + (hasHeads ? 1 : 0);
    }
    this.count = rows;
    const heads = hasHeads ? slices.length : 0;
    this.total = heads * HEAD + (rows - heads) * height;
  }

  at(index: number): Row {
    let [low, high] = [0, this.starts.length - 1];
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (this.starts[middle]! <= index) low = middle;
      else high = middle - 1;
    }
    const slice = this.slices[low]!;
    const row = index - this.starts[low]! - (this.hasHeads ? 1 : 0);
    if (row < 0) return { isHead: true, slice };
    const from = slice.from + row * this.columns;
    return { isHead: false, from, to: Math.min(slice.to, from + this.columns) };
  }

  /** The row in which the picture at a position of the order is. */
  rowOf(position: number): number {
    const n = this.slices.findIndex((slice) => position < slice.to);
    if (position < 0 || n < 0) return -1;
    const row = Math.floor((position - this.slices[n]!.from) / this.columns);
    return this.starts[n]! + (this.hasHeads ? 1 : 0) + row;
  }

  /** The position of the picture below this one, or above it with -1. */
  beside(position: number, by: 1 | -1): number {
    const index = this.rowOf(position);
    const row = this.at(index);
    const isHead = (n: number) => n >= 0 && n < this.count && this.at(n).isHead;
    const to = index + (isHead(index + by) ? 2 * by : by);
    if (row.isHead || to < 0 || to >= this.count) return position;
    const next = this.at(to);
    return next.isHead ? position : Math.min(next.from + position - row.from, next.to - 1);
  }

  /** How far below the top of the wall the picture at a position is. */
  topOf(position: number): number {
    const heads = this.hasHeads ? this.slices.findIndex((slice) => position < slice.to) + 1 : 0;
    return heads * HEAD + (this.rowOf(position) - heads) * this.height;
  }

  /** The position of the first picture that is whole below a height. */
  firstBelow(y: number): number {
    const slice = this.slices.find(({ to }) => this.topOf(to - 1) >= y) ?? this.slices.at(-1)!;
    const row = Math.max(0, Math.ceil((y - this.topOf(slice.from)) / this.height));
    return Math.min(slice.from + row * this.columns, slice.to - 1);
  }
}
