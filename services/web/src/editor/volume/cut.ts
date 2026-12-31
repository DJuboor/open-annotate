/** What the labels look like in a plane that goes through all slices, or in one of the slices. */
import { toMask } from "../canvas/convert";
import { pieces } from "../canvas/mask";
import { isTrack, type Keyframe, type Label } from "../types";
import type { Header } from "./copy";
import type { Plane } from "./planes";
import { type Slices, slicesOf } from "./stack";

type Shape = Keyframe["shape"];
const known = new WeakMap<object, Int32Array>();
const stacks = new WeakMap<object, Slices>();

/** The slices of a track. The same track is asked about again and again while somebody looks. */
export function stackOf(track: Parameters<typeof slicesOf>[0], count: number): Slices {
  let slices = stacks.get(track);
  if (!slices) {
    slices = slicesOf(track, count);
    stacks.set(track, slices);
  }
  return slices;
}

/** The filled parts of the columns of a slice: column, first row and end row, one after another. */
export function columnsOf(shape: Shape, width: number, height: number): Int32Array {
  let columns = known.get(shape);
  if (!columns) {
    const found: number[] = [];
    if ("w" in shape) {
      const { x, y, w = 0, h = 0 } = shape as { x: number; y: number; w: number; h: number };
      const [top, bottom] = [Math.round(y), Math.round(y + h)];
      for (let c = Math.round(x); c < Math.round(x + w); c++) found.push(c, top, bottom);
    } else {
      const mask =
        "counts" in shape
          ? shape
          : "rings" in shape
            ? toMask({ kind: "polygon", data: shape }, width, height)
            : null;
      if (mask) for (const piece of pieces(mask)) found.push(...piece);
    }
    columns = Int32Array.from(found);
    known.set(shape, columns);
  }
  return columns;
}

export interface Cut {
  /** Which label is where, counted from 1, row after row of the plane. */
  cells: Uint8Array;
  labels: Label[];
}

/** The labels in a plane at this depth. Lines and points have no inside, so they are not in it. */
export function cutOf(
  labels: Iterable<Label>,
  { width, height, slices }: Header,
  plane: Plane,
  depth: number,
): Cut | null {
  const cells = new Uint8Array(plane.width * plane.height);
  const shown: Label[] = [];
  const { across, down, fixed } = plane;
  // Goes from a place in the slices to the cell.
  const cell = (axis: 0 | 1 | 2, n: number) =>
    across.axis === axis
      ? across.flipped
        ? plane.width - 1 - n
        : n
      : (down.flipped ? plane.height - 1 - n : n) * plane.width;
  for (const label of labels) {
    if (!isTrack(label.data) || shown.length === 255) continue;
    const stack = stackOf(label.data, slices);
    const value = shown.length + 1;
    let any = false;
    const add = (z: number, shape: Shape) => {
      const columns = columnsOf(shape, width, height);
      for (let i = 0; i < columns.length; i += 3) {
        const [x, from, to] = [columns[i]!, columns[i + 1]!, columns[i + 2]!];
        if (fixed === 1) {
          if (depth < from || depth >= to) continue;
          cells[cell(0, x) + cell(2, z)] = value;
        } else if (fixed === 0) {
          if (x !== depth) continue;
          for (let y = from; y < to; y++) cells[cell(1, y) + cell(2, z)] = value;
        } else for (let y = from; y < to; y++) cells[cell(0, x) + cell(1, y)] = value;
        any = true;
      }
    };
    if (fixed === 2) {
      const at = stack.get(depth);
      if (at) add(depth, at.shape);
    } else for (const [z, { shape }] of stack) add(z, shape);
    if (any) shown.push(label);
  }
  return shown.length ? { cells, labels: shown } : null;
}

/** The lines around what each label fills, in cells of the plane. */
export function edgesOf({ cells, labels }: Cut, width: number, height: number): Path2D[] {
  const paths = labels.map(() => new Path2D());
  const at = (x: number, y: number) =>
    x < 0 || y < 0 || x >= width || y >= height ? 0 : cells[y * width + x]!;
  const line = (a: number, b: number, points: [number, number, number, number]) => {
    if (a === b) return;
    for (const value of [a, b]) {
      if (!value) continue;
      paths[value - 1]!.moveTo(points[0], points[1]);
      paths[value - 1]!.lineTo(points[2], points[3]);
    }
  };
  for (let y = 0; y <= height; y++) {
    // Neighbors with the same edge share one line, which is quicker to draw.
    let start = 0;
    let pair = 0;
    for (let x = 0; x <= width; x++) {
      const next = x < width ? at(x, y - 1) * 256 + at(x, y) : 0;
      if (next === pair) continue;
      if (pair) line(pair >> 8, pair & 255, [start, y, x, y]);
      [start, pair] = [x, next];
    }
  }
  for (let x = 0; x <= width; x++) {
    let start = 0;
    let pair = 0;
    for (let y = 0; y <= height; y++) {
      const next = y < height ? at(x - 1, y) * 256 + at(x, y) : 0;
      if (next === pair) continue;
      if (pair) line(pair >> 8, pair & 255, [x, start, x, y]);
      [start, pair] = [y, next];
    }
  }
  return paths;
}
