/** Turning shapes into other shapes, joining them, and cutting them out of each other. */
import type { Payloads } from "../types";
import {
  areaOfRing,
  around,
  type Bounds,
  clamp,
  corners,
  overlaps,
  type Point,
  rotate,
  round,
  type Shape,
  type ShapeData,
  simplify,
  simplifyRing,
  union,
} from "./geometry";
import { Bitmap, maskOf, measure, outlineOf, pieces } from "./mask";

type Mask = Payloads["mask"];
export type AreaKind = "bbox" | "polygon" | "mask";
export type Form = Pick<Shape, "kind" | "data">;
export interface Result {
  kind: AreaKind;
  data: ShapeData;
}

export const isArea = (kind: string): kind is AreaKind =>
  kind === "bbox" || kind === "polygon" || kind === "mask";

export function boundsOf({ kind, data }: Form): Bounds {
  switch (kind) {
    case "mask":
      return measure(data as Mask).bounds;
    case "bbox":
    case "table":
      return around(corners(data as Payloads["bbox"]));
    case "polygon":
      return around((data as Payloads["polygon"]).rings.flat());
    case "polyline":
      return around((data as Payloads["polyline"]).points);
    case "keypoints":
      return around(Object.values((data as Payloads["keypoints"]).points));
  }
}

export function toBox(shape: Form): Payloads["bbox"] {
  const { x0, y0, x1, y1 } = boundsOf(shape);
  return { x: round(x0), y: round(y0), w: round(x1 - x0), h: round(y1 - y0) };
}

/**
 * The smallest box around points, turned the way another one is: with its front at the same side,
 * judged by which side is the longer one, and facing the same way where both ends look alike.
 */
export function toTurnedBox(points: readonly Point[], like: Payloads["bbox"]): Payloads["bbox"] {
  let best: { angle: number; bounds: Bounds; area: number } | null = null;
  for (let angle = 0; angle < 90; angle += 0.5) {
    const bounds = around(points.map((p) => rotate(p, [0, 0], -angle)));
    const area = (bounds.x1 - bounds.x0) * (bounds.y1 - bounds.y0);
    if (area < (best?.area ?? Infinity)) best = { angle, bounds, area };
  }
  const { angle, bounds } = best!;
  const [across, down] = [bounds.x1 - bounds.x0, bounds.y1 - bounds.y0];
  const [x, y] = rotate([(bounds.x0 + bounds.x1) / 2, (bounds.y0 + bounds.y1) / 2], [0, 0], angle);
  const isWide = like.w > like.h;
  const swaps = across > down !== isWide;
  const [w, h] = swaps ? [down, across] : [across, down];
  const turned = angle + (swaps ? 90 : 0);
  const away = (r: number) => Math.abs(((((r - (like.r ?? 0)) % 360) + 540) % 360) - 180);
  const r = away(turned) <= away(turned + 180) ? turned : turned + 180;
  return { x: round(x - w / 2), y: round(y - h / 2), w: round(w), h: round(h), r: round(r) };
}

interface Step {
  shape: Form;
  value: 0 | 1;
  /** Paints a line along its edge, so far to both sides, and not what is within it. */
  edge?: number;
}

/** Paints areas one after the other, on no more of the picture than they cover. */
function paint(steps: Step[], width: number, height: number) {
  const all = steps.flatMap(({ shape, value, edge = 0 }) => {
    const { x0, y0, x1, y1 } = boundsOf(shape);
    return value ? [{ x0: x0 - edge, y0: y0 - edge, x1: x1 + edge, y1: y1 + edge }] : [];
  });
  const { x0, y0, x1, y1 } = all.reduce(union);
  const left = clamp(Math.floor(x0), 0, width);
  const top = clamp(Math.floor(y0), 0, height);
  const right = clamp(Math.ceil(x1), left, width);
  const bottom = clamp(Math.ceil(y1), top, height);
  const bitmap = new Bitmap(right - left, bottom - top);
  for (const { shape, value, edge } of steps) {
    if (edge) {
      for (const ring of toPolygon(shape)?.rings ?? [])
        for (const [i, [x, y]] of ring.entries()) {
          const [px, py] = ring.at(i - 1)!;
          bitmap.stroke([px - left, py - top], [x - left, y - top], edge, value);
        }
    } else if (shape.kind === "mask") {
      for (const [x, from, to] of pieces(shape.data as Mask)) {
        if (x < left || x >= right) continue;
        const column = (x - left) * bitmap.height - top;
        const [a, b] = [Math.max(from, top), Math.min(to, bottom)];
        if (b > a) bitmap.data.fill(value, column + a, column + b);
      }
    } else {
      const rings =
        shape.kind === "bbox"
          ? [corners(shape.data as Payloads["bbox"])]
          : (shape.data as Payloads["polygon"]).rings;
      bitmap.fill(
        rings.map((r) => r.map(([x, y]): Point => [x - left, y - top])),
        value,
      );
    }
  }
  return maskOf(bitmap.pieces(left, top), width, height);
}

export function toMask(shape: Form, width: number, height: number): Mask | null {
  return shape.kind === "mask" ? (shape.data as Mask) : paint([{ shape, value: 1 }], width, height);
}

/** A ring along pixel edges without its stairs. It still goes around the same pixels. */
function withoutStairs(ring: Point[]): Point[] {
  const smooth: Point[] = [];
  for (const [i, a] of ring.entries()) {
    const b = ring[(i + 1) % ring.length]!;
    const length = Math.abs(b[0] - a[0]) + Math.abs(b[1] - a[1]);
    const [dx, dy] = [Math.sign(b[0] - a[0]) / 2, Math.sign(b[1] - a[1]) / 2];
    smooth.push([a[0] + dx, a[1] + dy]);
    if (length > 1) smooth.push([b[0] - dx, b[1] - dy]);
  }
  return smooth;
}

/**
 * The outline of a mask with few points.
 *
 * @param tolerance How far, in pixels, it may be from the edge. Small masks get less.
 */
export function outlineRings(mask: Mask, tolerance = 1): Point[][] {
  return outlineOf(mask).flatMap((ring) => {
    const smooth = withoutStairs(ring);
    const area = areaOfRing(smooth);
    let length = 0;
    for (const [i, [x, y]] of smooth.entries()) {
      const [px, py] = smooth.at(i - 1)!;
      length += Math.hypot(x - px, y - py);
    }
    // A line this far off along the whole edge would change the area by a few percent.
    const simple = simplifyRing(smooth, Math.min(tolerance, (area / length) * 0.05));
    return simple.length >= 3 ? [simple] : [];
  });
}

export function toPolygon(shape: Form, tolerance = 1): Payloads["polygon"] | null {
  if (shape.kind === "polygon") return shape.data as Payloads["polygon"];
  if (shape.kind === "bbox")
    return {
      rings: [corners(shape.data as Payloads["bbox"]).map(([x, y]) => [round(x), round(y)])],
    };
  const rings = outlineRings(shape.data as Mask, tolerance);
  return rings.length ? { rings } : null;
}

/** The kind of an area that comes out of others: as they are, or else what the class allows. */
function kindFor(shapes: Form[], allowed: readonly string[]): "mask" | "polygon" | null {
  const order = shapes.some((s) => s.kind === "mask") ? ["mask", "polygon"] : ["polygon", "mask"];
  return (order.find((k) => allowed.includes(k)) as "mask" | "polygon" | undefined) ?? null;
}

const as = (kind: "mask" | "polygon", mask: Mask | null): Result | null => {
  const data = mask && (kind === "mask" ? mask : toPolygon({ kind: "mask", data: mask }));
  return data && { kind, data };
};

/** One shape from several. Boxes become the box around them all. */
export function join(
  shapes: Form[],
  allowed: readonly string[],
  width: number,
  height: number,
): Result | null {
  const kind = kindFor(shapes, allowed);
  if (!kind || shapes.every((s) => s.kind === "bbox")) {
    if (!allowed.includes("bbox")) return null;
    const { x0, y0, x1, y1 } = shapes.map(boundsOf).reduce(union);
    return { kind: "bbox", data: { x: x0, y: y0, w: round(x1 - x0), h: round(y1 - y0) } };
  }
  const all = shapes.map(boundsOf);
  const apart = all.every((a, i) => all.every((b, j) => i === j || !overlaps(a, b)));
  // Outlines that do not touch keep their exact points.
  if (kind === "polygon" && apart && shapes.every((s) => s.kind !== "mask"))
    return { kind, data: { rings: shapes.flatMap((s) => toPolygon(s)!.rings) } };
  const steps = shapes.map((shape) => ({ shape, value: 1 as const }));
  return as(kind, paint(steps, width, height));
}

/**
 * What is left of a shape without another one. Null when that is nothing.
 *
 * @param narrow Two outlines of the same edge never lie exactly on each other. Strips beside the
 *   other shape that are narrower than this are only what is between them, and go with it.
 */
export function cutOut(
  shape: Form,
  by: Form,
  allowed: readonly string[],
  width: number,
  height: number,
  narrow = 0,
): Result | null {
  const kind = kindFor([shape], allowed);
  if (!kind) return null;
  const painted = (...steps: Step[]) => paint(steps, width, height);
  const filled = (mask: Mask, value: 0 | 1 = 1): Step => ({
    shape: { kind: "mask", data: mask },
    value,
  });
  const rest = painted({ shape, value: 1 }, { shape: by, value: 0 });
  // What goes all around the other shape, such as a frame, is meant to be as narrow as it is.
  const isAround = !painted({ shape: by, value: 1 }, { shape, value: 0 });
  if (!rest || isAround || narrow < 1) return as(kind, rest);
  const core = painted(filled(rest), { ...filled(rest, 0), edge: narrow / 2 });
  const wide = core && painted(filled(core), { ...filled(core), edge: narrow / 2 + 1 });
  const strips = painted(
    { shape: by, value: 1 },
    { shape: by, value: 1, edge: narrow + 1 },
    ...(wide ? [filled(wide, 0)] : []),
  );
  return as(kind, strips ? painted(filled(rest), filled(strips, 0)) : rest);
}

/** The same outline or line with fewer points. Null when there is nothing to leave out. */
export function fewerPoints({ kind, data }: Form, tolerance: number): ShapeData | null {
  if (kind === "polyline") {
    const line = data as Payloads["polyline"];
    const points = simplify(line.points as Point[], tolerance);
    return points.length < line.points.length ? { ...line, points } : null;
  }
  if (kind !== "polygon") return null;
  const polygon = data as Payloads["polygon"];
  const rings = polygon.rings.map((ring) => {
    const simple = simplifyRing(ring as Point[], tolerance);
    return simple.length >= 3 ? simple : ring;
  });
  const count = (r: readonly (readonly unknown[])[]) => r.reduce((n, x) => n + x.length, 0);
  return count(rings) < count(polygon.rings) ? { ...polygon, rings } : null;
}

/** How much of two masks is the same, from 0 to 1. */
export function overlapOf(a: Mask, b: Mask): number {
  const [height, width] = a.size;
  const both = paint(
    [
      { shape: { kind: "mask", data: a }, value: 1 },
      { shape: { kind: "mask", data: b }, value: 1 },
    ],
    width,
    height,
  );
  const all = both ? measure(both).area : 0;
  return all ? (measure(a).area + measure(b).area - all) / all : 0;
}
