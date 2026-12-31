/**
 * Following an object through the scans of a drive: the box keeps its size, and in each scan it
 * goes to where the points look most like those that were in it before.
 */
import { type Cloud, pointsNear } from "./cloud";
import {
  add,
  type Box,
  carried,
  type Pose,
  placeIn,
  pointOf,
  pushed,
  turned,
  turnedBy,
  type Vec,
  within,
} from "./cuboid";
import { GROUND_NOISE, groundNear } from "./fit";

const RAD = Math.PI / 180;
/** Fewer points than this say nothing about where an object is. */
const FEW = 4;
const MODEL = 900;
/** The share of the known points that must be found again. */
const ENOUGH = 0.3;
/** How much worse the last place may explain the points before an object counts as moving. */
const STANDS = 0.03;

/** The points in a box, given by their places along its length, width and height. */
export function modelOf(cloud: Cloud, box: Box): number[] {
  const inside = within(box, 0.05);
  const ground = groundNear(cloud, box.center[0], box.center[1]);
  const points = pointsNear(cloud, box.center, Math.hypot(...box.size) / 2 + 0.1, (x, y, z) => {
    return inside(x, y, z) && z - ground(x, y) > GROUND_NOISE;
  });
  const found: number[] = [];
  for (let i = 0; i < points.length; i += 3)
    found.push(...placeIn(box, [points[i]!, points[i + 1]!, points[i + 2]!]));
  return thinned(found, MODEL);
}

export const thinned = (points: number[], most: number): number[] => {
  const step = Math.ceil(points.length / 3 / most);
  return step <= 1 ? points : points.filter((_, i) => Math.floor(i / 3) % step === 0);
};

/** How far an object may have gone: along its length, to its sides, and how much it turned. */
export interface Room {
  ahead: number;
  side: number;
  turn: number;
}

/** How far things of a size get from one scan to the next: people, bicycles and cars. */
export function roomFor([length, width]: Vec, seconds: number): Room {
  const speed = length < 1.3 ? 3 : length < 2.6 ? 9 : 22; // meters per second
  const ahead = speed * seconds + 0.15;
  return { ahead, side: length < 1.3 ? ahead : 0.25 + width * 0.12, turn: length < 1.3 ? 0 : 6 };
}

/**
 * Puts a box where the points of a model are found again, near where it is expected.
 *
 * @param still Where the box is if the object did not move since the last scan.
 */
export function settle(
  cloud: Cloud,
  model: readonly number[],
  expected: Box,
  room: Room,
  still?: Box,
): Box | null {
  if (model.length < FEW * 3) return null;
  const { size, center } = expected;
  const cell = Math.min(0.2, Math.max(0.08, Math.min(size[0], size[1]) * 0.1));
  const ground = groundNear(cloud, center[0], center[1]);
  const reach = Math.hypot(size[0], size[1]) / 2 + Math.max(room.ahead, room.side) + 0.3;
  const scene = pointsNear(cloud, center, reach, (x, y, z) => {
    const above = z - ground(x, y);
    return above > GROUND_NOISE && above < size[2] + 1;
  });
  if (scene.length < FEW * 3) return null;
  const key = (x: number, y: number, z: number) =>
    (Math.floor((x - center[0]) / cell) + 512) * 1_048_576 +
    (Math.floor((y - center[1]) / cell) + 512) * 1024 +
    Math.floor((z - center[2]) / (cell * 1.5)) +
    512;
  // Cells with points count fully, those beside them half, so that a near miss still pulls.
  const filled = new Map<number, number>();
  const cells = new Map<number, number[]>();
  for (let i = 0; i < scene.length; i += 3) {
    const k = key(scene[i]!, scene[i + 1]!, scene[i + 2]!);
    const list = cells.get(k);
    if (list) list.push(i);
    else cells.set(k, [i]);
  }
  for (const k of cells.keys())
    for (const [dx, dy] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]] as const) // biome-ignore format: a table
      filled.set(
        k + dx * 1_048_576 + dy * 1024,
        dx || dy ? Math.max(filled.get(k + dx * 1_048_576 + dy * 1024) ?? 0, 0.5) : 1,
      );

  const some = thinned([...model], 260);
  const scoreOf = (box: Box, points: readonly number[]): number => {
    const [c, s] = [Math.cos(box.rotation[2] * RAD), Math.sin(box.rotation[2] * RAD)];
    const [x, y, z] = box.center;
    let sum = 0;
    for (let i = 0; i < points.length; i += 3) {
      const [a, b] = [points[i]!, points[i + 1]!];
      sum += filled.get(key(x + a * c - b * s, y + a * s + b * c, z + points[i + 2]!)) ?? 0;
    }
    return sum / (points.length / 3);
  };
  let best = expected;
  let most = -1;
  const attempt = (box: Box, dear: number) => {
    const score = scoreOf(box, some) - dear;
    if (score > most) [most, best] = [score, box];
  };
  const around = (range: number, step: number) => {
    const n = Math.ceil(range / step);
    return Array.from({ length: 2 * n + 1 }, (_, i) => (i - n) * step);
  };
  for (const turn of around(room.turn, 3)) {
    const box = turnedBy(expected, 2, turn);
    for (const ahead of around(room.ahead, cell))
      for (const side of around(room.side, cell)) {
        // Of two places that look the same, the expected one.
        const far = Math.hypot(ahead / (room.ahead + 1e-3), side / (room.side + 1e-3));
        attempt(pushed(box, [ahead, side, 0]), 0.12 * far * far + 0.01 * Math.abs(turn / 6));
      }
  }
  const box = aligned(best, model, scene, cells, key, cell);
  const share = scoreOf(box, model);
  // What stands still seems to creep along with the sensor, because the beams on it do.
  if (still && scoreOf(still, model) > Math.max(share - STANDS, ENOUGH)) return still;
  // For the same reason only half of a turn is believed at once.
  const turn = turned(expected.rotation[2] - box.rotation[2]) / 2;
  return share < ENOUGH ? null : turnedBy(box, 2, turn);
}

/** Moves a box so that its known points lie on the closest points of the scan. */
function aligned(
  start: Box,
  model: readonly number[],
  scene: readonly number[],
  cells: ReadonlyMap<number, number[]>,
  key: (x: number, y: number, z: number) => number,
  cell: number,
): Box {
  let box = start;
  for (let round = 0; round < 8; round++) {
    const near = cell * (round < 4 ? 1.5 : 1);
    const pairs: [Vec, Vec][] = [];
    for (let i = 0; i < model.length; i += 3) {
      const from = pointOf(box, [model[i]!, model[i + 1]!, model[i + 2]!]);
      let least = near;
      let to: Vec | null = null;
      const middle = key(...from);
      for (let dx = -1; dx <= 1; dx++)
        for (let dy = -1; dy <= 1; dy++)
          for (const k of cells.get(middle + dx * 1_048_576 + dy * 1024) ?? []) {
            const off = Math.hypot(scene[k]! - from[0], scene[k + 1]! - from[1]);
            if (off < least) [least, to] = [off, [scene[k]!, scene[k + 1]!, scene[k + 2]!]];
          }
      if (to) pairs.push([from, to]);
    }
    if (pairs.length < FEW) break;
    const mean = (which: 0 | 1, axis: 0 | 1) =>
      pairs.reduce((sum, p) => sum + p[which][axis], 0) / pairs.length;
    const [ax, ay, bx, by] = [mean(0, 0), mean(0, 1), mean(1, 0), mean(1, 1)];
    let [along, across] = [0, 0];
    for (const [a, b] of pairs) {
      const [px, py, qx, qy] = [a[0] - ax, a[1] - ay, b[0] - bx, b[1] - by];
      along += px * qx + py * qy;
      across += px * qy - py * qx;
    }
    // The heading of something as small as a person cannot be told from its points.
    const small = Math.max(box.size[0], box.size[1]) < 1.3;
    const turn = small ? 0 : Math.max(-3, Math.min(3, Math.atan2(across, along) / RAD));
    const [c, s] = [Math.cos(turn * RAD), Math.sin(turn * RAD)];
    const [x, y] = [box.center[0] - ax, box.center[1] - ay];
    const center: Vec = [bx + x * c - y * s, by + x * s + y * c, box.center[2]];
    const moved = Math.hypot(center[0] - box.center[0], center[1] - box.center[1]);
    box = turnedBy({ ...box, center }, 2, turn);
    if (moved < 0.003 && Math.abs(turn) < 0.05) break;
  }
  return box;
}

/** The scans an object is followed through. */
export interface Drive {
  readonly fps: number;
  /** From each scan to the world. */
  readonly toWorld: (frame: number) => Pose;
  readonly toScan: (frame: number) => Pose;
  scan(frame: number): Promise<Cloud>;
}

export interface Followed {
  /** Where the object is, in the coordinates of each scan. */
  boxes: Map<number, Box>;
  /** The first scan in which it was not found any more. */
  lost: number | null;
}

const PATIENCE = 0.7; // seconds an object may be out of sight before it counts as lost

/** A box relative to the points of a scan, and back to the coordinates of the sensor. */
const inCloud = (box: Box, { offset }: Cloud): Box => ({
  ...box,
  center: add(box.center, offset, -1),
});
const outOf = (box: Box, { offset }: Cloud): Box => ({ ...box, center: add(box.center, offset) });

/**
 * Follows an object from one scan to another, in either direction.
 *
 * @param known Where people placed it, by scan. `from` is one of them.
 */
export async function follow(
  drive: Drive,
  known: ReadonlyMap<number, Box>,
  from: number,
  to: number,
  { tell, signal }: { tell?: (frame: number) => void; signal?: AbortSignal } = {},
): Promise<Followed> {
  const way = to > from ? 1 : -1;
  const world = (frame: number, box: Box) => carried(box, drive.toWorld(frame));
  const path = new Map([...known].map(([frame, box]) => [frame, world(frame, box)]));
  const boxes = new Map<number, Box>();
  const start = known.get(from)!;
  const first = await drive.scan(from);
  let model = modelOf(first, inCloud(start, first));
  const above = clearance(first, inCloud(start, first));
  const before = [...known.keys()]
    .filter((f) => (from - f) * way > 0)
    .sort((a, b) => (b - a) * way);
  let speed = before.length ? speedOf(path, before[0]!, from) : null;
  let missed = 0;
  for (let frame = from + way; (to - frame) * way >= 0; frame += way) {
    tell?.(frame);
    const cloud = await drive.scan(frame);
    if (signal?.aborted) break;
    const last = path.get(frame - way)!;
    const guess = speed
      ? turnedBy({ ...last, center: add(last.center, speed.by, way) }, 2, speed.turn * way)
      : last;
    const expected = inCloud(carried(guess, drive.toScan(frame)), cloud);
    const widest = roomFor(start.size, 1 / drive.fps);
    const room = speed
      ? { ...widest, ahead: Math.min(widest.ahead, 0.2 + widest.ahead * 0.2 * (1 + missed)) }
      : widest;
    if (speed && widest.turn === 0) room.side = room.ahead;
    const still = inCloud(carried(last, drive.toScan(frame)), cloud);
    const found = settle(cloud, model, expected, room, still);
    const box = grounded(cloud, found ?? expected, above);
    boxes.set(frame, outOf(box, cloud));
    path.set(frame, world(frame, boxes.get(frame)!));
    missed = found ? 0 : missed + 1;
    if (missed / drive.fps > PATIENCE) break;
    if (!found) continue;
    speed = speedOf(path, frame - way * Math.min(3, Math.abs(frame - from)), frame);
    model = thinned([...model, ...thinned(modelOf(cloud, box), MODEL / 3)], MODEL);
    // Loading the next scan may be instant, and the page has to stay usable.
    await new Promise((resolve) => setTimeout(resolve));
  }
  const last = [...boxes.keys()].at(-1);
  if (missed === 0 || last === undefined) return { boxes, lost: null };
  const lost = last - way * (missed - 1);
  for (let frame = lost; (last - frame) * way >= 0; frame += way) boxes.delete(frame);
  return { boxes, lost };
}

/** How far the bottom of a box is from the ground. */
function clearance(cloud: Cloud, { center: [x, y, z], size }: Box): number {
  return z - size[2] / 2 - groundNear(cloud, x, y)(x, y);
}

/** Puts a box as high above the ground as somebody placed it. */
function grounded(cloud: Cloud, box: Box, wanted: number): Box {
  const off = wanted - clearance(cloud, box);
  // A small step is the road; a large one is a bridge, or no ground at all.
  return Math.abs(off) < 0.3 ? { ...box, center: add(box.center, [0, 0, off * 0.5]) } : box;
}

/** How far an object goes and turns in the world from one scan to the next. */
function speedOf(path: ReadonlyMap<number, Box>, a: number, b: number) {
  const [p, q] = [path.get(a)!, path.get(b)!];
  const turn = turned(q.rotation[2] - p.rotation[2]) / (b - a);
  return { by: add(q.center, p.center, -1).map((v) => v / (b - a)) as unknown as Vec, turn };
}

/** How far a box may be off before it needs a keyframe of its own: meters and degrees. */
const LOOSE = { away: 0.08, turn: 2.5 };

/**
 * The frames that need a keyframe, so that moving evenly between them stays close to a path in
 * the world. The first and the last one always do, unless the object never moved.
 */
export function neededFrames(path: ReadonlyMap<number, Box>): number[] {
  const frames = [...path.keys()].sort((a, b) => a - b);
  const [first, last] = [frames[0]!, frames.at(-1)!];
  const off = (box: Box, by: Box) =>
    Math.max(
      Math.hypot(...add(box.center, by.center, -1)) / LOOSE.away,
      Math.abs(turned(box.rotation[2] - by.rotation[2])) / LOOSE.turn,
    );
  const between = (a: number, b: number): number[] => {
    const [from, to] = [path.get(a)!, path.get(b)!];
    let [worst, most] = [0, 1];
    for (const frame of frames) {
      if (frame <= a || frame >= b) continue;
      const share = (frame - a) / (b - a);
      const center = add(from.center, add(to.center, from.center, -1), share);
      const turn = turned(to.rotation[2] - from.rotation[2]) * share;
      const away = off(path.get(frame)!, turnedBy({ ...from, center }, 2, turn));
      if (away > most) [most, worst] = [away, frame];
    }
    return most > 1 ? [...between(a, worst), worst, ...between(worst, b)] : [];
  };
  const isStill = frames.every((f) => off(path.get(f)!, path.get(first)!) <= 1.5);
  return isStill ? [first] : [first, ...between(first, last), last];
}
