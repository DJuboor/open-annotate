/**
 * The shapes between two outlines. Each pixel knows how far it is from the edge in both, and what
 * lies in between has a distance in between, so an outline grows, shrinks and bends evenly.
 */

import { type Piece, pieces } from "../canvas/mask";
import type { Payloads } from "../types";

type Mask = Payloads["mask"];

/** A part of a picture, in whole pixels. */
export interface Area {
  x0: number;
  y0: number;
  width: number;
  height: number;
}

/** What a mask fills in a part of the picture, row after row. */
export function filledIn(mask: Mask, { x0, y0, width, height }: Area): Uint8Array {
  const filled = new Uint8Array(width * height);
  for (const [x, from, to] of pieces(mask)) {
    if (x < x0 || x >= x0 + width) continue;
    const end = Math.min(to - y0, height);
    for (let y = Math.max(0, from - y0); y < end; y++) filled[y * width + x - x0] = 1;
  }
  return filled;
}

/** The pieces of a mask from the pixels of a part of the picture. */
export function* piecesIn(
  inside: (i: number) => boolean,
  { x0, y0, width, height }: Area,
): Generator<Piece> {
  for (let x = 0; x < width; x++) {
    let start = -1;
    for (let y = 0; y <= height; y++) {
      const is = y < height && inside(y * width + x);
      if (is && start < 0) start = y;
      else if (!is && start >= 0) {
        yield [x + x0, start + y0, y + y0];
        start = -1;
      }
    }
  }
}

/** The part of the picture around some masks, with room at each side. */
export function areaAround(masks: readonly Mask[], room: number): Area {
  let [x0, y0, x1, y1] = [Infinity, Infinity, 0, 0];
  for (const mask of masks)
    for (const [x, from, to] of pieces(mask)) {
      x0 = Math.min(x0, x);
      x1 = Math.max(x1, x + 1);
      y0 = Math.min(y0, from);
      y1 = Math.max(y1, to);
    }
  const [height, width] = masks[0]!.size;
  x0 = Math.max(0, x0 - room);
  y0 = Math.max(0, y0 - room);
  return {
    x0,
    y0,
    width: Math.min(width, x1 + room) - x0,
    height: Math.min(height, y1 + room) - y0,
  };
}

/** The squared distances along one line, after Felzenszwalb and Huttenlocher. */
function along(line: Float64Array, n: number, out: Float64Array, v: Int32Array, z: Float64Array) {
  let k = 0;
  v[0] = 0;
  z[0] = -Infinity;
  z[1] = Infinity;
  for (let q = 1; q < n; q++) {
    const meet = (p: number) => (line[q]! + q * q - (line[p]! + p * p)) / (2 * q - 2 * p);
    let s = meet(v[k]!);
    while (s <= z[k]!) s = meet(v[--k]!);
    v[++k] = q;
    z[k] = s;
    z[k + 1] = Infinity;
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1]! < q) k++;
    const p = v[k]!;
    out[q] = (q - p) * (q - p) + line[p]!;
  }
}

/** For each pixel, how far it is to the next one that is filled, or that is not. */
function toNext(filled: Uint8Array, wanted: 0 | 1, width: number, height: number): Float64Array {
  const FAR = 1e9; // a number, because infinity minus infinity is none
  const far = new Float64Array(width * height);
  for (let i = 0; i < far.length; i++) far[i] = filled[i] === wanted ? 0 : FAR;
  const n = Math.max(width, height);
  const [line, out] = [new Float64Array(n), new Float64Array(n)];
  const [v, z] = [new Int32Array(n), new Float64Array(n + 1)];
  for (let x = 0; x < width; x++) {
    for (let y = 0; y < height; y++) line[y] = far[y * width + x]!;
    along(line, height, out, v, z);
    for (let y = 0; y < height; y++) far[y * width + x] = out[y]!;
  }
  for (let y = 0; y < height; y++) {
    line.set(far.subarray(y * width, (y + 1) * width));
    along(line, width, out, v, z);
    for (let x = 0; x < width; x++) far[y * width + x] = Math.sqrt(out[x]!);
  }
  return far;
}

/** How far each pixel is inside the edge; below zero outside of it. */
export function depthOf(filled: Uint8Array, width: number, height: number): Float32Array {
  const [inside, outside] = [toNext(filled, 0, width, height), toNext(filled, 1, width, height)];
  return Float32Array.from(inside, (d, i) => (d ? d - 0.5 : 0.5 - outside[i]!));
}

/** How far the middle of what is filled is from the corner. */
function middleOf(filled: Uint8Array, width: number): [number, number] {
  let [x, y, count] = [0, 0, 0];
  for (let i = 0; i < filled.length; i++) {
    if (!filled[i]) continue;
    x += i % width;
    y += Math.floor(i / width);
    count += 1;
  }
  return [x / count, y / count];
}

/** So many shapes between two masks, from the first to the second. Each is a list of pieces. */
export function shapesBetween(first: Mask, second: Mask, count: number): Piece[][] {
  const area = areaAround([first, second], 1);
  const { width, height } = area;
  const [a, b] = [filledIn(first, area), filledIn(second, area)];
  const [from, to] = [depthOf(a, width, height), depthOf(b, width, height)];
  // Things that do not even touch from one slice to the other have moved, so they move here too.
  const isApart = !a.some((filled, i) => filled && b[i]);
  const [p, q] = isApart
    ? [middleOf(a, width), middleOf(b, width)]
    : [
        [0, 0],
        [0, 0],
      ];
  return Array.from({ length: count }, (_, n) => {
    const share = (n + 1) / (count + 1);
    const [dx, dy] = [q[0]! - p[0]!, q[1]! - p[1]!];
    const [ax, ay] = [Math.round(dx * share), Math.round(dy * share)];
    const [bx, by] = [Math.round(dx * (share - 1)), Math.round(dy * (share - 1))];
    const read = (depth: Float32Array, i: number, mx: number, my: number) => {
      if (!isApart) return depth[i]!;
      const [x, y] = [(i % width) - mx, Math.floor(i / width) - my];
      return x < 0 || y < 0 || x >= width || y >= height ? -1e6 : depth[y * width + x]!;
    };
    const inside = (i: number) =>
      read(from, i, ax, ay) * (1 - share) + read(to, i, bx, by) * share > 0;
    return [...piecesIn(inside, area)];
  });
}
