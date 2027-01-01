/**
 * Fitting boxes to points: where the ground is, which points belong to the object that somebody
 * clicked, and the tightest upright box around them.
 *
 * A sensor sees only the sides that face it. What it could not see is filled in with the size
 * that boxes of the class usually have, away from the sensor.
 */
import { type Cloud, pointsNear } from "./cloud";
import { type Box, turned, type Vec, within } from "./cuboid";

const RAD = Math.PI / 180;
/** Lower than this above the ground, points belong to the ground. */
export const GROUND_NOISE = 0.14;
/**
 * Of many scans added up the ground is thicker, as no pose is exact, and things that went by left
 * single points between the others. There are also enough points for small gaps.
 */
const ADDED = { noise: 0.3, gaps: [0.25, 0.15], least: 3 };
const MOST_POINTS = 2500;
const LONGEST = 16;
const BESIDE = 1.2; // how far from a click the closest point may be
const SMALL = 1.2; // people, cones and poles
const ROOM = 0.1; // boxes are drawn with this much room around the points

/** The ground around a place, as its height at any point nearby. */
export type Ground = (x: number, y: number) => number;

/** Fits a plane to the lowest points around a place. */
export function groundNear(cloud: Cloud, x: number, y: number): Ground {
  for (const reach of [7, 15, 40]) {
    const spots = lowSpots(cloud, x, y, reach);
    if (spots.length >= 4) return planeThrough(spots, x, y);
  }
  return () => cloud.min[2];
}

/** A low point of each square meter. The very lowest is often an echo from below the ground. */
function lowSpots(cloud: Cloud, x: number, y: number, reach: number): Vec[] {
  const squares = new Map<number, Vec[]>();
  const points = pointsNear(cloud, [x, y], reach);
  const step = 3 * Math.max(1, Math.floor(points.length / 3 / 40_000));
  for (let i = 0; i < points.length; i += step) {
    const point = [points[i]!, points[i + 1]!, points[i + 2]!] as const;
    const key = Math.floor(point[0]) * 100_003 + Math.floor(point[1]);
    const square = squares.get(key);
    if (square) square.push(point);
    else squares.set(key, [point]);
  }
  return Array.from(squares.values(), (square) => {
    square.sort((a, b) => a[2] - b[2]);
    return square[Math.floor(square.length / 10)]!;
  });
}

function planeThrough(spots: Vec[], x: number, y: number): Ground {
  const heights = spots.map((s) => s[2]).sort((a, b) => a - b);
  const level = heights[Math.floor(heights.length / 4)]!;
  let plane: Ground = () => level;
  for (const near of [0.5, 0.3, 0.15]) {
    const [n, sx, sy, sz, xx, xy, yy, xz, yz] = [0, 0, 0, 0, 0, 0, 0, 0, 0];
    const sums = [n, sx, sy, sz, xx, xy, yy, xz, yz];
    for (const [px, py, pz] of spots) {
      if (Math.abs(pz - plane(px, py)) > near) continue;
      const [u, v] = [px - x, py - y];
      for (const [i, value] of [1, u, v, pz, u * u, u * v, v * v, u * pz, v * pz].entries())
        sums[i]! += value;
    }
    const solved = solve(sums as Sums);
    if (!solved) break;
    const [a, b, c] = solved;
    plane = (px, py) => c + a * (px - x) + b * (py - y);
  }
  return plane;
}

type Sums = [number, number, number, number, number, number, number, number, number];

/** Least squares for z = a x + b y + c. Nothing when the spots do not say how it slopes. */
function solve([n, x, y, z, xx, xy, yy, xz, yz]: Sums): Vec | null {
  if (n < 4) return null;
  const [cxx, cxy, cyy] = [xx - (x * x) / n, xy - (x * y) / n, yy - (y * y) / n];
  const [cxz, cyz] = [xz - (x * z) / n, yz - (y * z) / n];
  const det = cxx * cyy - cxy * cxy;
  if (det < n * n * 0.01) return [0, 0, z / n];
  const [a, b] = [(cxz * cyy - cyz * cxy) / det, (cyz * cxx - cxz * cxy) / det];
  if (Math.hypot(a, b) > 0.4) return [0, 0, z / n];
  return [a, b, (z - a * x - b * y) / n];
}

export interface Hints {
  /** The size that boxes of the class usually have. */
  typical?: Vec | null;
  /** Several boxes agree on that size, so a side that is shorter was only seen in part. */
  isSure?: boolean;
  /**
   * The last boxes of the class. Most objects stand along the last one or across it. Before the
   * first one that is where the sensor looks, along its x axis.
   */
  known?: readonly Box[];
  /** Where the scan was made from, when that is known. */
  sensor: Vec | null;
  /** The boxes of other objects. What is in them belongs to those. */
  taken?: readonly Box[];
  /** The points are those of many scans. */
  isAdded?: boolean;
}

export type Fit = { box: Box; points: number } | "nothing" | "too large";

/** Finds the object at a place of the scan, or right beside it, and fits a box around it. */
export function fitObject(cloud: Cloud, place: Vec, hints: Hints): Fit {
  const { typical, sensor, taken = [], isAdded } = hints;
  const range = sensor ? Math.hypot(place[0] - sensor[0], place[1] - sensor[1]) : 20;
  const ground = groundNear(cloud, place[0], place[1]);
  const others = taken.map((box) => within(box, 0.1));
  const noise = isAdded ? ADDED.noise : GROUND_NOISE;
  const reach = Math.min(0.35 + range * 0.006, 0.8);
  const gaps = isAdded ? ADDED.gaps : [1, 0.6, 0.35].map((part) => part * reach);
  const highest = typical ? typical[2] * 1.3 + 0.3 : 5; // without the tree above a car
  const standing = pointsNear(cloud, place, LONGEST, (x, y, z) => {
    const above = z - ground(x, y);
    return above > noise && above < highest && !others.some((holds) => holds(x, y, z));
  });
  const seed = closest(standing, place);
  if (!seed) return "nothing";
  const longest = typical ? Math.max(typical[0], typical[1]) * 1.3 + 0.2 : LONGEST;
  const widest = typical ? Math.min(typical[0], typical[1]) * 1.5 + 0.4 : LONGEST;
  let found: Fit = "nothing";
  // Things that stand close together become one, so try again with smaller gaps.
  for (const gap of gaps) {
    const points = connected(standing, seed, gap, sensor, isAdded ? ADDED.least : 1);
    if (points.length < 5 * 3) break;
    const plan = planOf(points, 0, 90, yawOfLast(hints) ?? (sensor ? 0 : undefined));
    if (Math.max(...plan.size) > longest || Math.min(...plan.size) > widest) {
      found = "too large";
      continue;
    }
    const usual = typical ?? plan.size;
    const small = Math.max(usual[0], usual[1]) < SMALL;
    const fitted = small ? post(points, hints) : completed(plan, hints);
    const [x, y] = fitted.center;
    const height = topOf(points) - ground(x, y);
    // Beams get further apart with the distance, so the highest one may miss the top.
    const missed = typical ? typical[2] - height : 0;
    const tall = missed > 0 && missed < 0.03 + range * 0.012 ? typical![2] : height;
    const box: Box = {
      center: [x, y, ground(x, y) + tall / 2],
      size: [...fitted.size, tall],
      rotation: [0, 0, turned(fitted.yaw)],
    };
    return { box, points: points.length / 3 };
  }
  return found;
}

/** The point closest to a place. From above, people click the middle of a car, where few are. */
function closest(points: number[], place: Vec): Vec | null {
  let best = -1;
  let least = BESIDE;
  for (let i = 0; i < points.length; i += 3) {
    const [x, y, z] = [points[i]! - place[0], points[i + 1]! - place[1], points[i + 2]! - place[2]];
    const off = Math.hypot(x, y) + Math.abs(z) / 10;
    if (off < least) [least, best] = [off, i];
  }
  return best < 0 ? null : [points[best]!, points[best + 1]!, points[best + 2]!];
}

/**
 * The points that hang together with a place, seen from above. Far away the beams come in low and
 * leave long gaps behind every edge, so gaps may be longer in the direction of the sensor.
 *
 * @param least How many points lie next to each other where something is.
 */
function connected(
  points: number[],
  seed: Vec,
  gap: number,
  sensor: Vec | null,
  least: number,
): number[] {
  const cell = gap / 2;
  const [dx, dy] = sensor ? [seed[0] - sensor[0], seed[1] - sensor[1]] : [0, 0];
  const range = Math.hypot(dx, dy);
  const [c, s] = range ? [dx / range, dy / range] : [1, 0];
  const deep = cell * (1 + Math.min(range * 0.04, 1.5));
  const key = (px: number, py: number) => {
    const [x, y] = [px - seed[0], py - seed[1]];
    return Math.round((x * c + y * s) / deep) * 100_003 + Math.round((y * c - x * s) / cell);
  };
  const cells = new Map<number, number[]>();
  for (let i = 0; i < points.length; i += 3) {
    const k = key(points[i]!, points[i + 1]!);
    const list = cells.get(k);
    if (list) list.push(i);
    else cells.set(k, [i]);
  }
  for (const [k, there] of cells) if (there.length < least) cells.delete(k);
  const around: number[] = [];
  for (let x = -2; x <= 2; x++) for (let y = -2; y <= 2; y++) around.push(x * 100_003 + y);
  const todo = around.filter((k) => cells.has(k));
  const seen = new Set(todo);
  const found: number[] = [];
  for (let k = todo.pop(); k !== undefined; k = todo.pop()) {
    for (const i of cells.get(k)!) found.push(i);
    for (const step of around) {
      if (seen.has(k + step) || !cells.has(k + step)) continue;
      seen.add(k + step);
      todo.push(k + step);
    }
  }
  // Leaves above a car are not a part of it.
  const byHeight = found.sort((a, b) => points[a + 2]! - points[b + 2]!);
  const space = Math.max(0.6, range * 0.03);
  let [from, to] = [0, byHeight.length];
  for (let i = 1; i < byHeight.length; i++) {
    const [low, high] = [points[byHeight[i - 1]! + 2]!, points[byHeight[i]! + 2]!];
    if (high - low < space) continue;
    if (low < seed[2] - 0.01) from = i;
    else {
      to = i;
      break;
    }
  }
  return byHeight.slice(from, to).flatMap((i) => [points[i]!, points[i + 1]!, points[i + 2]!]);
}

const topOf = (points: number[]): number => {
  const heights = points.filter((_, i) => i % 3 === 2).sort((a, b) => a - b);
  return heights[Math.floor((heights.length - 1) * 0.998)]!;
};

/** A rectangle on the ground. */
interface Plan {
  center: readonly [number, number];
  size: readonly [number, number];
  yaw: number;
}

/**
 * The rectangle whose sides lie closest to the points (Zhang et al., "Efficient L-shape fitting
 * for vehicle detection using laser scanners", 2017). Few points and round bumpers fit many turns
 * about as well: then it stands along or across the last one.
 */
function planOf(points: number[], from: number, to: number, heading?: number): Plan {
  const step = 3 * Math.max(1, Math.floor(points.length / 3 / MOST_POINTS));
  const xs: number[] = [];
  const ys: number[] = [];
  for (let i = 0; i < points.length; i += step) {
    xs.push(points[i]!);
    ys.push(points[i + 1]!);
  }
  const [us, vs] = [new Float64Array(xs.length), new Float64Array(xs.length)];
  // A few points of mirrors, antennas and noise may stick out.
  const out = Math.floor(xs.length * 0.003);
  const measure = (yaw: number) => {
    const [c, s] = [Math.cos(yaw * RAD), Math.sin(yaw * RAD)];
    for (let i = 0; i < xs.length; i++) {
      us[i] = xs[i]! * c + ys[i]! * s;
      vs[i] = ys[i]! * c - xs[i]! * s;
    }
    return [ends(us, out), ends(vs, out)] as const;
  };
  let best = from;
  let most = -1;
  const attempt = (yaw: number) => {
    const [[u0, u1], [v0, v1]] = measure(yaw);
    let score = 0;
    for (let i = 0; i < us.length; i++) {
      const [u, v] = [us[i]!, vs[i]!];
      const off = Math.min(Math.abs(u - u0), Math.abs(u1 - u), Math.abs(v - v0), Math.abs(v1 - v));
      score += 1 / Math.max(off, 0.03);
    }
    // The corner of a bumper is flat as well, but the rectangle along it is larger.
    score /= Math.sqrt(Math.max(u1 - u0, 0.3) * Math.max(v1 - v0, 0.3));
    if (heading !== undefined) score *= 1 + 0.3 * Math.cos((yaw - heading) * 4 * RAD);
    if (score > most) [most, best] = [score, yaw];
  };
  for (let yaw = from; yaw < to; yaw += 1) attempt(yaw);
  const middle = best;
  for (let yaw = middle - 0.8; yaw < middle + 0.9; yaw += 0.2) attempt(yaw);
  const [[u0, u1], [v0, v1]] = measure(best);
  const [c, s] = [Math.cos(best * RAD), Math.sin(best * RAD)];
  const [u, v] = [(u0 + u1) / 2, (v0 + v1) / 2];
  return { center: [u * c - v * s, u * s + v * c], size: [u1 - u0, v1 - v0], yaw: best };
}

/** The lowest and the highest value after leaving a few out. */
function ends(values: Float64Array, out: number): readonly [number, number] {
  if (out === 0) {
    let [low, high] = [Infinity, -Infinity];
    for (const v of values) {
      if (v < low) low = v;
      if (v > high) high = v;
    }
    return [low, high];
  }
  const sorted = values.slice().sort();
  return [sorted[out]!, sorted[sorted.length - 1 - out]!];
}

const across = ({ center, size, yaw }: Plan): Plan => ({
  center,
  size: [size[1], size[0]],
  yaw: yaw + 90,
});

/** Whether the ends of a side were in sight, for length and width. */
function inSight(plan: Plan, sensor: Vec | null): readonly [boolean, boolean] {
  if (!sensor) return [true, true];
  const [x, y] = [plan.center[0] - sensor[0], plan.center[1] - sensor[1]];
  const angle = Math.atan2(y, x) - plan.yaw * RAD;
  // The length is seen on the long side, so from beside the object and not from behind.
  return [Math.abs(Math.sin(angle)) > 0.22, Math.abs(Math.cos(angle)) > 0.22];
}

const yawOfLast = ({ known }: Hints): number | undefined => known?.at(-1)?.rotation[2];

/** How badly a plan explains a size. Objects rather stand along the last one than across it. */
function misfit(plan: Plan, typical: Vec, hints: Hints): number {
  const seen = inSight(plan, hints.sensor);
  const [length, width] = [0, 1].map((i) => {
    const off = Math.log(plan.size[i]! / typical[i]!);
    return Math.abs(off) * (off > 0.15 ? 3 : seen[i] ? 1 : 0.2);
  });
  const off = plan.yaw - (yawOfLast(hints) ?? plan.yaw);
  return length! + width! + 0.15 * Math.sin(off * RAD) ** 2;
}

/** How far the sensor is to the left of an object, in meters. On its right that is negative. */
function asideOf([x, y]: readonly number[], yaw: number, sensor: Vec): number {
  return (sensor[1] - y!) * Math.cos(yaw * RAD) - (sensor[0] - x!) * Math.sin(yaw * RAD);
}

/**
 * The yaw of an object, or the opposite one when its front is probably there. Traffic keeps to
 * one side of the street, so the sensor sees most cars from the same side. Those in line with
 * it go the same way as each other.
 */
export function facing(center: readonly number[], yaw: number, hints: Hints): number {
  const { known = [], sensor } = hints;
  const like = (other = 0) => turned(Math.abs(turned(yaw - other)) <= 90 ? yaw : yaw + 180);
  if (!sensor) return like(yawOfLast(hints));
  const isBeside = (aside: number) => Math.abs(aside) > 1.5;
  const asides = known.map((box) => asideOf(box.center, box.rotation[2], sensor));
  const usual = asides.filter(isBeside).reduce((sum, aside) => sum + Math.sign(aside), 0);
  const here = asideOf(center, yaw, sensor);
  if (isBeside(here) && usual) return turned(here * usual > 0 ? yaw : yaw + 180);
  return like(known.findLast((_, i) => !isBeside(asides[i]!))?.rotation[2]);
}

/** Says which side of a plan is the length and where its front is, and adds what nobody saw. */
function completed(plan: Plan, hints: Hints): Plan {
  const { typical, sensor, isSure } = hints;
  const other = across(plan);
  const swap = typical
    ? misfit(other, typical, hints) < misfit(plan, typical, hints)
    : other.size[0] > other.size[1];
  const chosen = swap ? other : plan;
  return {
    ...(typical ? extended(chosen, typical, sensor, isSure ? 0.8 : 0) : chosen),
    yaw: facing(chosen.center, chosen.yaw, hints),
  };
}

/**
 * The plan of a person, a cone or a pole. Points say where its middle is and how wide it is from
 * where the sensor stands, and nothing about its heading.
 */
function post(points: number[], hints: Hints): Plan {
  const { typical, sensor } = hints;
  const count = points.length / 3;
  const mean = [0, 1].map((i) => points.reduce((s, v, k) => (k % 3 === i ? s + v : s), 0) / count);
  const [x, y] = [mean[0]! - (sensor?.[0] ?? 0), mean[1]! - (sensor?.[1] ?? 0)];
  const far = Math.hypot(x, y) || 1;
  const [c, s] = [x / far, y / far];
  let [near, end, left, right] = [Infinity, -Infinity, -Infinity, Infinity];
  for (let i = 0; i < points.length; i += 3) {
    const [u, v] = [points[i]! * c + points[i + 1]! * s, points[i + 1]! * c - points[i]! * s];
    [near, end] = [Math.min(near, u), Math.max(end, u)];
    [left, right] = [Math.max(left, v), Math.min(right, v)];
  }
  const wide = Math.max(left - right, end - near);
  const known = typical && wide < Math.max(typical[0], typical[1]) * 1.2;
  const size: Plan["size"] = known ? [typical[0], typical[1]] : [wide, wide];
  const [u, v] = [(near + end) / 2, (left + right) / 2];
  return { center: [u * c - v * s, u * s + v * c], size, yaw: yawOfLast(hints) ?? 0 };
}

/** Fills in what was out of sight, behind the side that faces the sensor. */
function extended(plan: Plan, usual: Vec, sensor: Vec | null, enough: number): Plan {
  const seen = inSight(plan, sensor);
  const size = plan.size.map((s, i) =>
    s < usual[i]! * (seen[i] ? enough : 1) ? usual[i]! : s,
  ) as [number, number];
  const [c, s] = [Math.cos(plan.yaw * RAD), Math.sin(plan.yaw * RAD)];
  const [x, y] = [plan.center[0] - (sensor?.[0] ?? 0), plan.center[1] - (sensor?.[1] ?? 0)];
  const away = (along: number, i: 0 | 1) =>
    sensor ? Math.sign(along) * Math.max(0, (size[i] - plan.size[i]) / 2 - ROOM) : 0;
  const [u, v] = [away(x * c + y * s, 0), away(y * c - x * s, 1)];
  const center = [plan.center[0] + u * c - v * s, plan.center[1] + u * s + v * c] as const;
  return { center, size, yaw: plan.yaw };
}

/**
 * Fits a box again to the points in and around it. It keeps its heading, give or take 15°, and
 * grows a little further when more points turn up next to it.
 */
export function refit(cloud: Cloud, box: Box, sensor: Vec | null): Box | null {
  let fitted = tightened(cloud, box, sensor, 0.6);
  for (let i = 0; fitted && i < 3; i++) {
    const next = tightened(cloud, fitted, sensor, 0.25);
    if (!next) break;
    const change = Math.hypot(...next.size.map((s, k) => s - fitted!.size[k]!));
    fitted = next;
    if (change < 0.02) break;
  }
  return fitted;
}

function tightened(cloud: Cloud, box: Box, sensor: Vec | null, most: number): Box | null {
  const [length, width] = box.size;
  const ground = groundNear(cloud, box.center[0], box.center[1]);
  const margin = Math.min(most, Math.max(0.2, Math.min(length, width) * 0.3));
  const upright: Box = {
    ...box,
    size: [length, width, box.size[2] + 1],
    rotation: [0, 0, box.rotation[2]],
  };
  const inside = within(upright, margin);
  const points = pointsNear(
    cloud,
    box.center,
    Math.hypot(length, width) / 2 + margin,
    (x, y, z) => inside(x, y, z) && z - ground(x, y) > GROUND_NOISE,
  );
  if (points.length < 5 * 3) return null;
  const yaw = box.rotation[2];
  const plan = planOf(points, yaw - 15, yaw + 15.5);
  const small = Math.max(length, width) < SMALL;
  const { center, size } = small ? post(points, { sensor }) : extended(plan, box.size, sensor, 0.6);
  const base = ground(center[0], center[1]);
  const tall = topOf(points) - base;
  return {
    center: [center[0], center[1], base + tall / 2],
    size: [size[0], size[1], tall],
    rotation: [0, 0, small ? yaw : turned(plan.yaw)],
  };
}

/** Stands a plan somebody drew on the ground, as high as the points in it. */
export function raised(cloud: Cloud, box: Box, usual: number): Box {
  const ground = groundNear(cloud, box.center[0], box.center[1]);
  const base = ground(box.center[0], box.center[1]);
  const inside = within({
    ...box,
    center: [box.center[0], box.center[1], base],
    size: [box.size[0], box.size[1], 10],
  });
  const points = pointsNear(
    cloud,
    box.center,
    Math.hypot(box.size[0], box.size[1]) / 2,
    (x, y, z) => inside(x, y, z) && z - ground(x, y) > GROUND_NOISE,
  );
  const tall = points.length >= 5 * 3 ? topOf(points) - base : usual;
  return {
    ...box,
    center: [box.center[0], box.center[1], base + tall / 2],
    size: [box.size[0], box.size[1], tall],
  };
}
