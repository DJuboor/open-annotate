/**
 * The points of a scan: reading the file the server made ("OAPC", described in the server's
 * media module), and finding the points near a place.
 *
 * Points are sorted into square columns on the ground, so those near an object are a few runs in
 * the arrays. A spread-out sample of one in eight comes first, which is what slow graphics cards
 * draw while the view moves.
 */
import { type Box, type Vec, within } from "./cuboid";

export interface Cloud {
  readonly count: number;
  /** Points in the original file, when there were too many for a browser. */
  readonly total: number;
  /** x, y, z in meters, relative to offset. */
  readonly positions: Float32Array;
  /** Red, green, blue and the strength of the return. */
  readonly tints: Uint8Array;
  readonly offset: Vec;
  readonly min: Vec;
  readonly max: Vec;
  readonly intensity: boolean;
  readonly color: boolean;
  /** The first points are a sample of the whole scan. */
  readonly sample: number;
  readonly columns: Columns;
  /** Of all scans of a drive added up: the scan of each point, and the first and last there. */
  readonly seen: Uint16Array | null;
  /** 1 for points that are left out, because they are of something that moved. */
  gone: Uint8Array | null;
  /** How high the scanner was at the scan of each point. Roads go up and down. */
  readonly base: Float32Array | null;
}

interface Columns {
  readonly size: number;
  readonly across: number;
  readonly along: number;
  /** Where each column begins, for the sample and then for the rest. */
  readonly starts: readonly [Uint32Array, Uint32Array];
}

/** First point and number of points, one after the other. */
export type Run = readonly [start: number, count: number];

const ONE_IN = 8;
const MOST_COLUMNS = 400_000;

interface Header {
  count: number;
  total: number;
  offset: Vec;
  min: Vec;
  max: Vec;
  intensity: boolean;
  color: boolean;
  scans?: boolean;
}

/** Reads the file. Throws when it is not one of ours or ends too early. */
export function parseCloud(file: ArrayBuffer): Cloud {
  const magic = new TextDecoder().decode(new Uint8Array(file, 0, Math.min(4, file.byteLength)));
  if (magic !== "OAPC") throw new Error("This is not a point cloud");
  const length = new DataView(file).getUint32(4, true);
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(file, 8, length))) as Header;
  const { count } = header;
  let at = 8 + length;
  const positions = new Float32Array(file, at, count * 3);
  at += count * 12;
  const seen = header.scans ? new Uint16Array(file, at, count * 3) : null;
  at += seen ? count * 6 : 0;
  const strengths = header.intensity ? new Uint8Array(file, at, count) : null;
  at += strengths ? count : 0;
  const colors = header.color ? new Uint8Array(file, at, count * 3) : null;
  return {
    ...header,
    ...sortIntoColumns(header, positions, strengths, colors, seen),
    gone: null,
    base: null,
  };
}

function sortIntoColumns(
  { count, min, max }: Header,
  positions: Float32Array,
  strengths: Uint8Array | null,
  colors: Uint8Array | null,
  scans: Uint16Array | null = null,
) {
  const [wide, deep] = [max[0] - min[0], max[1] - min[1]];
  const size = Math.max(1, Math.sqrt((wide * deep) / MOST_COLUMNS), Math.max(wide, deep) / 4000);
  const across = Math.floor(wide / size) + 1;
  const along = Math.floor(deep / size) + 1;
  const starts = [
    new Uint32Array(across * along + 1),
    new Uint32Array(across * along + 1),
  ] as const;
  const columnOf = new Uint32Array(count);
  for (let i = 0; i < count; i++) {
    const x = Math.floor((positions[i * 3]! - min[0]) / size);
    const y = Math.floor((positions[i * 3 + 1]! - min[1]) / size);
    const column =
      Math.min(Math.max(y, 0), along - 1) * across + Math.min(Math.max(x, 0), across - 1);
    columnOf[i] = column;
    const part = starts[isSample(i) ? 0 : 1];
    part[column + 1] = part[column + 1]! + 1;
  }
  let sum = 0;
  for (const part of starts) {
    part[0] = sum;
    for (let c = 1; c < part.length; c++) part[c] = part[c]! + part[c - 1]!;
    sum = part.at(-1)!;
  }
  const next = [starts[0].slice(), starts[1].slice()] as const;
  const sorted = new Float32Array(count * 3);
  const tints = new Uint8Array(count * 4);
  const seen = scans && new Uint16Array(count * 3);
  for (let i = 0; i < count; i++) {
    const to = next[isSample(i) ? 0 : 1][columnOf[i]!]!++;
    sorted[to * 3] = positions[i * 3]!;
    sorted[to * 3 + 1] = positions[i * 3 + 1]!;
    sorted[to * 3 + 2] = positions[i * 3 + 2]!;
    if (colors) {
      tints[to * 4] = colors[i * 3]!;
      tints[to * 4 + 1] = colors[i * 3 + 1]!;
      tints[to * 4 + 2] = colors[i * 3 + 2]!;
    }
    tints[to * 4 + 3] = strengths?.[i] ?? 255;
    if (seen) for (let k = 0; k < 3; k++) seen[to * 3 + k] = scans[i * 3 + k]!;
  }
  const columns: Columns = { size, across, along, starts };
  return { positions: sorted, tints, columns, sample: starts[0].at(-1)!, seen };
}

// Every eighth point would leave out whole beams of a scanner, so the place shifts.
const isSample = (i: number) => (i + Math.floor(i / ONE_IN) * 3) % ONE_IN === 0;

/** Where the points around a place are, in a square that reaches this far to every side. */
export function runsNear(cloud: Cloud, x: number, y: number, reach: number): Run[] {
  const { size, across, along, starts } = cloud.columns;
  const column = (v: number, low: number, most: number) =>
    Math.min(Math.max(Math.floor((v - low) / size), 0), most - 1);
  const [x0, x1] = [x - reach, x + reach].map((v) => column(v, cloud.min[0], across)) as [
    number,
    number,
  ];
  const [y0, y1] = [y - reach, y + reach].map((v) => column(v, cloud.min[1], along)) as [
    number,
    number,
  ];
  const runs: Run[] = [];
  for (const part of starts) {
    for (let row = y0; row <= y1; row++) {
      const start = part[row * across + x0]!;
      const count = part[row * across + x1 + 1]! - start;
      if (count) runs.push([start, count]);
    }
  }
  return runs;
}

/** Points around a place for which a test holds, as x, y, z, x, y, z, ... */
export function pointsNear(
  cloud: Cloud,
  [x, y]: readonly number[],
  reach: number,
  keep: (x: number, y: number, z: number) => boolean = () => true,
): number[] {
  const { positions: p, gone } = cloud;
  const found: number[] = [];
  for (const [start, count] of runsNear(cloud, x!, y!, reach)) {
    for (let i = start * 3; i < (start + count) * 3; i += 3) {
      if (gone?.[i / 3]) continue;
      const [px, py, pz] = [p[i]!, p[i + 1]!, p[i + 2]!];
      if (Math.abs(px - x!) <= reach && Math.abs(py - y!) <= reach && keep(px, py, pz))
        found.push(px, py, pz);
    }
  }
  return found;
}

/** A cloud of a few points that were picked from others. */
export function cloudOf(points: readonly number[]): Cloud {
  const positions = Float32Array.from(points);
  const count = positions.length / 3;
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < positions.length; i++) {
    min[i % 3] = Math.min(min[i % 3]!, positions[i]!);
    max[i % 3] = Math.max(max[i % 3]!, positions[i]!);
  }
  const about = { count, total: count, offset: [0, 0, 0] as const, min, max };
  const header = { ...about, intensity: false, color: false };
  return { ...header, ...sortIntoColumns(header, positions, null, null), gone: null, base: null };
}

/** How many points are in a box. */
export function countInside(cloud: Cloud, box: Box): number {
  const reach = Math.hypot(...box.size) / 2;
  const inside = within(box);
  let count = 0;
  const { positions: p, gone } = cloud;
  for (const [start, length] of runsNear(cloud, box.center[0], box.center[1], reach))
    for (let i = start * 3; i < (start + length) * 3; i += 3)
      if (inside(p[i]!, p[i + 1]!, p[i + 2]!) && !gone?.[i / 3]) count += 1;
  return count;
}

/**
 * The point that is seen under the pointer: of those within reach on the screen, the closest.
 *
 * @param project The matrix from positions to clip space, by columns.
 * @param at Where the pointer is, from -1 to 1 in both directions.
 * @param reach How far away a point may be, in the same units.
 * @param wider When nothing is within reach, the point that is nearest on the screen counts, up to
 *   so many times as far away.
 * @param seen Where a point is seen, for lenses that a matrix cannot tell it of.
 */
export function pointUnder(
  cloud: Cloud,
  project: ArrayLike<number>,
  at: readonly [number, number],
  reach: readonly [number, number],
  wider = 1,
  seen: ((x: number, y: number, z: number) => readonly [number, number] | null) | null = null,
): Vec | null {
  const { positions: p, count, gone } = cloud;
  const [a, b, , d, e, f, , h, i, j, , l, m, n, , q] = Array.from(project) as number[];
  let best = -1;
  let least = Infinity;
  let beside = -1;
  let nearest = wider * wider;
  for (let k = 0; k < count * 3; k += 3) {
    const [x, y, z] = [p[k]!, p[k + 1]!, p[k + 2]!];
    const w = d! * x + h! * y + l! * z + q!;
    if (w <= 0 || gone?.[k / 3]) continue;
    const bent = seen?.(x, y, z);
    if (seen && !bent) continue;
    const dx = Math.abs((bent ? bent[0] : (a! * x + e! * y + i! * z + m!) / w) - at[0]) / reach[0];
    if (dx > wider) continue;
    const dy = Math.abs((bent ? bent[1] : (b! * x + f! * y + j! * z + n!) / w) - at[1]) / reach[1];
    const off = dx * dx + dy * dy;
    if (off > 1) {
      if (off < nearest) [nearest, beside] = [off, k];
      continue;
    }
    // From above nothing is closer than anything else, so the highest point wins.
    const far = l || d || h ? w * (1 + off * 0.02) : -z + off * 0.3;
    if (far < least) [least, best] = [far, k];
  }
  if (best < 0) best = beside;
  return best < 0 ? null : [p[best]!, p[best + 1]!, p[best + 2]!];
}
