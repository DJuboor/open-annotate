/** Points, bounds and distances. All coordinates are pixels of the original picture. */
import type { Payloads, ShapeKind, Skeleton } from "../types";

export type Point = [number, number];
export interface Bounds {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}
export type ShapeData = Payloads[ShapeKind];

/** What the canvas draws: one label at one place. */
export type Shape = {
  [K in ShapeKind]: {
    readonly id: string;
    readonly kind: K;
    readonly data: Payloads[K];
    readonly color: string;
    readonly name: string;
    /** Dashed: a model made it and nobody touched it yet. Ghost, dotted: from somebody else. */
    readonly look?: "dashed" | "ghost";
    /** Worked out from the shapes before and after it in time. */
    readonly between?: boolean;
    readonly skeleton?: Skeleton | null;
    /** A group that nobody separated. It is hatched, so nobody takes it for one object. */
    readonly crowd?: boolean;
    /** The line of a box is drawn around it, not over its edge. */
    readonly outside?: boolean;
  };
}[ShapeKind];

const RADIANS = Math.PI / 180;

/** Hundredths of a pixel are precise enough, and keep what is saved small. */
export const round = (n: number): number => Math.round(n * 100) / 100;
export const clamp = (n: number, low: number, high: number): number =>
  Math.max(low, Math.min(high, n));

export function rotate([x, y]: Point, [cx, cy]: Point, degrees: number): Point {
  if (!degrees) return [x, y];
  const cos = Math.cos(degrees * RADIANS);
  const sin = Math.sin(degrees * RADIANS);
  return [cx + (x - cx) * cos - (y - cy) * sin, cy + (x - cx) * sin + (y - cy) * cos];
}

export const centerOf = (b: Payloads["bbox"]): Point => [b.x + b.w / 2, b.y + b.h / 2];

/** The corners of a box from its top left, clockwise. */
export function corners(b: Payloads["bbox"]): [Point, Point, Point, Point] {
  const c = centerOf(b);
  const at = (x: number, y: number) => rotate([x, y], c, b.r ?? 0);
  return [at(b.x, b.y), at(b.x + b.w, b.y), at(b.x + b.w, b.y + b.h), at(b.x, b.y + b.h)];
}

export function around(points: Iterable<readonly [number, number, ...unknown[]]>): Bounds {
  const b = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
  for (const [x, y] of points) {
    if (x < b.x0) b.x0 = x;
    if (x > b.x1) b.x1 = x;
    if (y < b.y0) b.y0 = y;
    if (y > b.y1) b.y1 = y;
  }
  return b;
}

export const union = (a: Bounds, b: Bounds): Bounds => ({
  x0: Math.min(a.x0, b.x0),
  y0: Math.min(a.y0, b.y0),
  x1: Math.max(a.x1, b.x1),
  y1: Math.max(a.y1, b.y1),
});
export const overlaps = (a: Bounds, b: Bounds): boolean =>
  a.x0 <= b.x1 && b.x0 <= a.x1 && a.y0 <= b.y1 && b.y0 <= a.y1;
export const within = (a: Bounds, b: Bounds): boolean =>
  a.x0 >= b.x0 && a.x1 <= b.x1 && a.y0 >= b.y0 && a.y1 <= b.y1;

/** How much of `a` lies within `b`, from 0 to 1. Of what is larger than `b`, how much it fills. */
export function shareWithin(a: Bounds, b: Bounds): number {
  const along = (from: number, to: number, start: number, end: number) => {
    const most = Math.min(to - from, end - start);
    const both = Math.min(to, end) - Math.max(from, start);
    return most > 0 ? Math.max(0, both) / most : Number(both >= 0);
  };
  return along(a.x0, a.x1, b.x0, b.x1) * along(a.y0, a.y1, b.y0, b.y1);
}

/** How far a point is from a line between two others, and where on it the closest point is. */
export function toSegment(
  [x, y]: Point,
  [ax, ay]: Point,
  [bx, by]: Point,
): { distance: number; at: Point } {
  const dx = bx - ax;
  const dy = by - ay;
  const length = dx * dx + dy * dy;
  const t = length ? clamp(((x - ax) * dx + (y - ay) * dy) / length, 0, 1) : 0;
  const at: Point = [ax + t * dx, ay + t * dy];
  return { distance: Math.hypot(x - at[0], y - at[1]), at };
}

/** The lines a shape consists of: rings of a polygon, the path of a line. Closed ones repeat their start. */
export function outlines(shape: Pick<Shape, "kind" | "data">): Point[][] {
  switch (shape.kind) {
    case "bbox":
    case "table": {
      const c = corners(shape.data as Payloads["bbox"]);
      return [[...c, c[0]]];
    }
    case "polygon":
      return (shape.data as Payloads["polygon"]).rings.map((r) => [...r, r[0]!] as Point[]);
    case "polyline":
      return [(shape.data as Payloads["polyline"]).points as Point[]];
    default:
      return [];
  }
}

export interface Nearest {
  distance: number;
  at: Point;
  /** Which line, and after which of its points. */
  line: number;
  after: number;
}

export function nearestOnOutline(
  shape: Pick<Shape, "kind" | "data">,
  point: Point,
): Nearest | null {
  let best: Nearest | null = null;
  outlines(shape).forEach((points, line) => {
    for (let i = 0; i + 1 < points.length; i++) {
      const { distance, at } = toSegment(point, points[i]!, points[i + 1]!);
      if (!best || distance < best.distance) best = { distance, at, line, after: i };
    }
  });
  return best;
}

/** The same shape somewhere else. Masks move by whole pixels; see moveMask. */
export function moved<K extends Exclude<ShapeKind, "mask">>(
  kind: K,
  data: Payloads[K],
  dx: number,
  dy: number,
): Payloads[K];
export function moved(kind: ShapeKind, data: ShapeData, dx: number, dy: number): ShapeData {
  const by = (p: readonly [number, number]): Point => [round(p[0] + dx), round(p[1] + dy)];
  switch (kind) {
    case "bbox":
    case "table": {
      const b = data as Payloads["bbox"];
      return { ...b, x: round(b.x + dx), y: round(b.y + dy) };
    }
    case "polygon": {
      const p = data as Payloads["polygon"];
      return { ...p, rings: p.rings.map((r) => r.map((q) => by(q as Point))) };
    }
    case "polyline": {
      const p = data as Payloads["polyline"];
      return { ...p, points: p.points.map((q) => by(q as Point)) };
    }
    case "keypoints": {
      const k = data as Payloads["keypoints"];
      const points = Object.entries(k.points).map(([id, [x, y, seen]]) => [
        id,
        [...by([x, y]), seen],
      ]);
      return { ...k, points: Object.fromEntries(points) };
    }
    default:
      return data;
  }
}

/** How far something can move without leaving a room. */
export function keepInside(b: Bounds, dx: number, dy: number, room: Bounds): Point {
  const limit = (d: number, before: number, after: number) =>
    // What already hangs over the edge may stay there, but not move further out.
    clamp(d, Math.min(0, before), Math.max(0, after));
  return [limit(dx, room.x0 - b.x0, room.x1 - b.x1), limit(dy, room.y0 - b.y0, room.y1 - b.y1)];
}

/** The same bounds, larger by a share of their size on every side. */
export const grown = ({ x0, y0, x1, y1 }: Bounds, share: number): Bounds => {
  const [dx, dy] = [(x1 - x0) * share, (y1 - y0) * share];
  return { x0: x0 - dx, y0: y0 - dy, x1: x1 + dx, y1: y1 + dy };
};

/** Which sides of a box a handle moves: -1 is left or top, 1 right or bottom, 0 neither. */
export type Handle = readonly [-1 | 0 | 1, -1 | 0 | 1];
export const HANDLES: readonly Handle[] = [
  [-1, -1],
  [0, -1],
  [1, -1],
  [1, 0],
  [1, 1],
  [0, 1],
  [-1, 1],
  [-1, 0],
];

export function handleAt(b: Payloads["bbox"], [hx, hy]: Handle): Point {
  const [cx, cy] = centerOf(b);
  return rotate([cx + (hx * b.w) / 2, cy + (hy * b.h) / 2], [cx, cy], b.r ?? 0);
}

/** A box after one of its handles went to a point. Going past the other side turns it over. */
export function resized(
  box: Payloads["bbox"],
  handle: Handle,
  to: Point,
  { ratio = false, center = false }: { ratio?: boolean; center?: boolean } = {},
): Payloads["bbox"] {
  const angle = box.r ?? 0;
  const middle = centerOf(box);
  const fixed = center ? middle : handleAt(box, [-handle[0], -handle[1]] as unknown as Handle);
  // Seen in the direction of the box, everything is a plain rectangle.
  const [dx, dy] = rotate([to[0] - fixed[0], to[1] - fixed[1]], [0, 0], -angle);
  const times = center ? 2 : 1;
  let w = handle[0] ? Math.abs(dx) * times : box.w;
  let h = handle[1] ? Math.abs(dy) * times : box.h;
  if (ratio && box.w && box.h) {
    const grow =
      handle[0] && handle[1] ? Math.max(w / box.w, h / box.h) : handle[0] ? w / box.w : h / box.h;
    w = box.w * grow;
    h = box.h * grow;
  }
  w = Math.max(w, 0.5);
  h = Math.max(h, 0.5);
  const sx = handle[0] && !center ? (Math.sign(dx) || handle[0]) * (w / 2) : 0;
  const sy = handle[1] && !center ? (Math.sign(dy) || handle[1]) * (h / 2) : 0;
  const [ox, oy] = rotate([sx, sy], [0, 0], angle);
  const c: Point = [fixed[0] + ox, fixed[1] + oy];
  return { ...box, x: round(c[0] - w / 2), y: round(c[1] - h / 2), w: round(w), h: round(h) };
}

/** A box between two points. */
export function boxFrom(a: Point, b: Point): Payloads["bbox"] {
  const x = round(Math.min(a[0], b[0]));
  const y = round(Math.min(a[1], b[1]));
  return { x, y, w: round(Math.abs(a[0] - b[0])), h: round(Math.abs(a[1] - b[1])) };
}

/** Drops points that lie closer than the tolerance to the line between their neighbors. */
export function simplify(points: Point[], tolerance: number): Point[] {
  if (points.length < 3) return points;
  const keep = new Uint8Array(points.length);
  keep[0] = keep[points.length - 1] = 1;
  const stack: [number, number][] = [[0, points.length - 1]];
  while (stack.length) {
    const [from, to] = stack.pop()!;
    let far = 0;
    let index = 0;
    for (let i = from + 1; i < to; i++) {
      const { distance } = toSegment(points[i]!, points[from]!, points[to]!);
      if (distance > far) [far, index] = [distance, i];
    }
    if (far > tolerance) {
      keep[index] = 1;
      stack.push([from, index], [index, to]);
    }
  }
  return points.filter((_, i) => keep[i]);
}

/** The same for a ring, which has no ends: it is cut at two points far from each other. */
export function simplifyRing(ring: Point[], tolerance: number): Point[] {
  if (ring.length < 5) return ring;
  let far = 0;
  let index = 0;
  ring.forEach(([x, y], i) => {
    const d = Math.hypot(x - ring[0]![0], y - ring[0]![1]);
    if (d > far) [far, index] = [d, i];
  });
  const first = simplify(ring.slice(0, index + 1), tolerance);
  const second = simplify([...ring.slice(index), ring[0]!], tolerance);
  return [...first, ...second.slice(1, -1)];
}

export function areaOfRing(ring: readonly (readonly [number, number])[]): number {
  let area = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    area += (ring[j]![0] - ring[i]![0]) * (ring[j]![1] + ring[i]![1]);
  }
  return Math.abs(area) / 2;
}
