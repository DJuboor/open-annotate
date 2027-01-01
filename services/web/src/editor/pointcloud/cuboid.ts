/**
 * Boxes in space: length along x, width along y and height along z, then turned by roll, pitch
 * and yaw. The front is where x points.
 */
import type { Payloads } from "../types";

export type Vec = readonly [number, number, number];

/** A cuboid whose center is relative to the offset of the scan, like its points. */
export interface Box {
  readonly center: Vec;
  readonly size: Vec;
  readonly rotation: Vec;
}

export const SMALLEST = 0.05;
const RAD = Math.PI / 180;

export const add = (a: Vec, b: Vec, times = 1): Vec => [
  a[0] + b[0] * times,
  a[1] + b[1] * times,
  a[2] + b[2] * times,
];
export const dot = (a: Vec, b: Vec): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const round = (v: number, digits: number) => Math.round(v * 10 ** digits) / 10 ** digits;

/** The same direction as a number from -180 to 180. */
export const turned = (degrees: number): number => {
  const angle = ((((degrees + 180) % 360) + 360) % 360) - 180;
  return angle === -180 ? 180 : angle;
};

export function fromData(data: Payloads["cuboid"], offset: Vec): Box {
  const { center, size, rotation = [0, 0, 0] } = data;
  return { center: add(center as Vec, offset, -1), size: size as Vec, rotation: rotation as Vec };
}

/** Where something is from: three rows of four numbers that turn and move a position. */
export type Pose = readonly number[];
export const STILL: Pose = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];

/** Two poses after each other: first b, then a. */
export function joined(a: Pose, b: Pose): Pose {
  return [0, 4, 8].flatMap((row) =>
    [0, 1, 2, 3].map(
      (i) =>
        a[row]! * b[i]! +
        a[row + 1]! * b[i + 4]! +
        a[row + 2]! * b[i + 8]! +
        (i === 3 ? a[row + 3]! : 0),
    ),
  );
}

/** A pose for positions that are relative to one offset, with a result relative to another. */
export function shifted(m: Pose, from: Vec, to: Vec): Pose {
  const at = add(placed(m, from), to, -1);
  return m.map((v, i) => (i % 4 === 3 ? at[(i - 3) / 4]! : v));
}

export const placed = (m: Pose, [x, y, z]: Vec): Vec => [
  m[0]! * x + m[1]! * y + m[2]! * z + m[3]!,
  m[4]! * x + m[5]! * y + m[6]! * z + m[7]!,
  m[8]! * x + m[9]! * y + m[10]! * z + m[11]!,
];

/** The way back. Poses only turn and move, so the turn is undone by its transpose. */
export function inverse(m: Pose): Pose {
  const turn = [m[0]!, m[4]!, m[8]!, 0, m[1]!, m[5]!, m[9]!, 0, m[2]!, m[6]!, m[10]!, 0];
  const [x, y, z] = placed(turn, [m[3]!, m[7]!, m[11]!]);
  return [...turn.slice(0, 3), -x, ...turn.slice(4, 7), -y, ...turn.slice(8, 11), -z];
}

/** A cuboid as it is seen from where a pose leads. */
export function carried<T extends Box | Payloads["cuboid"]>(data: T, m: Pose): T {
  if (m === STILL) return data;
  const turned = m.map((v, i) => (i % 4 === 3 ? 0 : v));
  const rotation = (data.rotation ?? [0, 0, 0]) as Vec;
  const axes = axesOf({ center: [0, 0, 0], size: [1, 1, 1], rotation });
  const [ahead, left, up] = axes.map((axis) => placed(turned, axis)) as [Vec, Vec, Vec];
  return {
    ...data,
    center: placed(m, data.center as Vec),
    rotation: [
      Math.atan2(left[2], up[2]) / RAD,
      Math.asin(Math.max(-1, Math.min(1, -ahead[2]))) / RAD,
      Math.atan2(ahead[1], ahead[0]) / RAD,
    ],
  };
}

/** What is saved: the coordinates of the original file, to the millimetre. */
export function toData(box: Box, offset: Vec): Payloads["cuboid"] {
  const center = add(box.center, offset) as [number, number, number];
  return tidied({ center, size: [...box.size], rotation: [...box.rotation] });
}

export function tidied({ center, size, rotation = [0, 0, 0] }: Payloads["cuboid"]) {
  const mm = (v: number[]) => v.map((n) => round(n, 3)) as [number, number, number];
  return {
    center: mm(center),
    size: mm(size.map((n) => Math.max(n, SMALLEST))),
    rotation: rotation.map((n) => round(turned(n), 2)) as [number, number, number],
  };
}

/** The directions of length, width and height. */
export function axesOf({ rotation: [roll, pitch, yaw] }: Box): readonly [Vec, Vec, Vec] {
  const [sr, cr] = [Math.sin(roll * RAD), Math.cos(roll * RAD)];
  const [sp, cp] = [Math.sin(pitch * RAD), Math.cos(pitch * RAD)];
  const [sy, cy] = [Math.sin(yaw * RAD), Math.cos(yaw * RAD)];
  return [
    [cy * cp, sy * cp, -sp],
    [cy * sp * sr - sy * cr, sy * sp * sr + cy * cr, cp * sr],
    [cy * sp * cr + sy * sr, sy * sp * cr - cy * sr, cp * cr],
  ];
}

/** A point given by its distances from the middle along length, width and height. */
export function pointOf(box: Box, [a, b, c]: Vec): Vec {
  const [x, y, z] = axesOf(box);
  return add(add(add(box.center, x, a), y, b), z, c);
}

/** The opposite of pointOf. */
export function placeIn(box: Box, point: Vec): Vec {
  const from = add(point, box.center, -1);
  const [x, y, z] = axesOf(box);
  return [dot(from, x), dot(from, y), dot(from, z)];
}

/** A test for whether points are in a box. */
export function within(box: Box, margin = 0): (x: number, y: number, z: number) => boolean {
  const axes = axesOf(box);
  const { center, size } = box;
  return (px, py, pz) => {
    const [x, y, z] = [px - center[0], py - center[1], pz - center[2]];
    for (let i = 0; i < 3; i++) {
      const axis = axes[i]!;
      if (Math.abs(x * axis[0] + y * axis[1] + z * axis[2]) > size[i]! / 2 + margin) return false;
    }
    return true;
  };
}

/** Bottom then top, each from the front left around: front left, rear left, rear right, front right. */
export function cornersOf(box: Box): Vec[] {
  const [l, w, h] = box.size.map((s) => s / 2) as unknown as Vec;
  return [-h, h].flatMap((z) =>
    [
      [l, w],
      [-l, w],
      [-l, -w],
      [l, -w],
    ].map(([x, y]) => pointOf(box, [x!, y!, z])),
  );
}

/** Pulls sides of a box. The opposite sides stay where they are. */
export function pulled(box: Box, side: Vec, by: Vec): Box {
  const size = box.size.map((s, i) => Math.max(SMALLEST, s + side[i]! * by[i]!)) as unknown as Vec;
  const shift = size.map((s, i) => (side[i]! * (s - box.size[i]!)) / 2) as unknown as Vec;
  return { ...box, size, center: pointOf(box, shift) };
}

export const moved = (box: Box, by: Vec): Box => ({ ...box, center: add(box.center, by) });

/** Moves a box along its own length and width, and straight up. */
export function pushed(box: Box, [forward, left, up]: Vec): Box {
  const yaw = box.rotation[2] * RAD;
  const [c, s] = [Math.cos(yaw), Math.sin(yaw)];
  return moved(box, [forward * c - left * s, forward * s + left * c, up]);
}

/** Turns a box around one of its axes: 0 rolls, 1 pitches, 2 changes the heading. */
export function turnedBy(box: Box, axis: 0 | 1 | 2, degrees: number): Box {
  const rotation = [...box.rotation] as [number, number, number];
  rotation[axis] = turned(rotation[axis] + degrees);
  return { ...box, rotation };
}

/** Calls the longer side of the ground plan the width, for boxes that lie across. */
export function quarterTurned(box: Box): Box {
  const [l, w, h] = box.size;
  return { ...turnedBy(box, 2, 90), size: [w, l, h] };
}

/** Where a ray enters a box, as a multiple of its direction; null when it misses. */
export function entry(box: Box, from: Vec, direction: Vec): number | null {
  const start = placeIn(box, from);
  const axes = axesOf(box);
  let [near, far] = [-Infinity, Infinity];
  for (let i = 0; i < 3; i++) {
    const speed = dot(direction, axes[i]!);
    const half = box.size[i]! / 2;
    if (Math.abs(speed) < 1e-9) {
      if (Math.abs(start[i]!) > half) return null;
      continue;
    }
    const [a, b] = [(-half - start[i]!) / speed, (half - start[i]!) / speed];
    near = Math.max(near, Math.min(a, b));
    far = Math.min(far, Math.max(a, b));
  }
  return near <= far && far >= 0 ? near : null;
}
