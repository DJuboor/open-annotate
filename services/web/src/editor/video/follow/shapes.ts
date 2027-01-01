/** Shapes of every kind are followed by the box around them, and move and grow with it. */
import { boundsOf, type Form } from "../../canvas/convert";
import type { ShapeData } from "../../canvas/geometry";
import type { Payloads } from "../../types";
import { type TrackShape, tidy } from "../tracks";
import type { Box } from "./tracker";

const LEAST = 10; // pixels that there have to be for finding something again
const NARROW = 0.25; // the same as a share of the longer side, for lines

/** The box around a shape. A line along an edge gets some of what is beside it. */
export function boxAround(kind: Form["kind"], shape: TrackShape): Box {
  const { x0, y0, x1, y1 } = boundsOf({ kind, data: shape as ShapeData });
  const least = Math.max(LEAST, NARROW * Math.max(x1 - x0, y1 - y0));
  const wide = (low: number, high: number, by: number) => {
    const size = Math.max(high - low, by);
    return [(low + high - size) / 2, size] as const;
  };
  const isLine = kind === "polyline" || kind === "keypoints";
  const [x, w] = wide(x0, x1, isLine ? least : 1);
  const [y, h] = wide(y0, y1, isLine ? least : 1);
  return [x, y, w, h];
}

/** The shape where the box around it went from one place to another. */
export function carried<T extends TrackShape>(shape: T, from: Box, to: Box): T {
  const [right, down] = [to[2] / from[2], to[3] / from[3]];
  const move = <P extends readonly number[]>([x, y, ...rest]: P) =>
    [to[0] + (x! - from[0]) * right, to[1] + (y! - from[1]) * down, ...rest] as unknown as P;
  if ("w" in shape) {
    const { x, y, w, h, r } = shape as Payloads["bbox"];
    if (!r) {
      const [left, top] = move([x, y]);
      return tidy({ ...shape, x: left!, y: top!, w: w * right, h: h * down });
    }
    // The box around a turned one says how large it is, but not along which of its sides.
    const grown = Math.sqrt(right * down);
    const [cx, cy] = move([x + w / 2, y + h / 2]);
    const [width, height] = [w * grown, h * grown];
    return tidy({ ...shape, x: cx! - width / 2, y: cy! - height / 2, w: width, h: height });
  }
  if ("rings" in shape) {
    const rings = (shape as Payloads["polygon"]).rings.map((ring) => ring.map((p) => move(p)));
    return tidy({ ...shape, rings });
  }
  if (!("points" in shape)) return shape;
  const { points } = shape as Payloads["polyline"] | Payloads["keypoints"];
  const moved = Array.isArray(points)
    ? points.map((p) => move(p))
    : Object.fromEntries(Object.entries(points).map(([id, p]) => [id, move(p)]));
  return tidy({ ...shape, points: moved });
}
