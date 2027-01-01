/**
 * Lenses that bend straight lines, with the numbers of OpenCV: a pinhole with four, five or eight
 * of them, and a fisheye with four.
 */
import { inverse, type Pose, placed, type Vec } from "./cuboid";

/** What the server says about a camera whose lens is known. */
export interface Glass {
  readonly kind: "pinhole" | "fisheye";
  /** Three rows of three: from across, down and ahead to pixels. */
  readonly matrix: readonly number[];
  readonly distortion: readonly number[];
  /** From the camera to the scan. */
  readonly pose: Pose;
}

const WIDEST = 1.9; // radians from the middle of a fisheye, which see a little behind themselves
const FURTHEST = 10; // across or down for each meter ahead, in a pinhole

export class Optics {
  /** From the scan to across, down and ahead of the camera. */
  readonly toCamera: Pose;
  private readonly limit: number;

  constructor(private readonly glass: Glass) {
    this.toCamera = inverse(glass.pose);
    // Beyond some angle the numbers mean nothing, and things outside would appear in the picture.
    const most = glass.kind === "fisheye" ? WIDEST : FURTHEST;
    let limit = 0;
    for (const step = most / 1000; limit + step <= most; limit += step)
      if (this.away(limit + step) <= this.away(limit)) break;
    this.limit = limit;
  }

  /** Whether lines stay straight, so that the graphics of a usual camera are enough. */
  static isStraight = ({ kind, distortion }: Glass): boolean =>
    kind === "pinhole" && !distortion.some(Boolean);

  /** How far from the middle something is seen: by its angle in a fisheye, or its distance. */
  private away(r: number): number {
    const [k1 = 0, k2 = 0, k3 = 0, k4 = 0, k5 = 0, k6 = 0, k7 = 0, k8 = 0] = this.glass.distortion;
    const s = r * r;
    if (this.glass.kind === "fisheye") return r * (1 + s * (k1 + s * (k2 + s * (k3 + s * k4))));
    return (r * (1 + s * (k1 + s * (k2 + s * k5)))) / (1 + s * (k6 + s * (k7 + s * k8)));
  }

  /** From across and down, for each meter ahead, to pixels. null where the lens sees nothing. */
  pixel([x, y, z]: Vec): readonly [number, number] | null {
    const { kind, matrix: m, distortion } = this.glass;
    let [a, b] = [x, y];
    const beside = Math.hypot(x, y);
    if (kind === "fisheye") {
      const angle = Math.atan2(beside, z);
      if (angle > this.limit) return null;
      const by = beside > 1e-9 ? this.away(angle) / beside : 0;
      [a, b] = [x * by, y * by];
    } else {
      const r = beside / z;
      if (z < 0.01 || r > this.limit) return null;
      const by = r > 1e-9 ? this.away(r) / r : 1;
      const [p, q] = [x / z, y / z];
      const [, , p1 = 0, p2 = 0] = distortion;
      a = p * by + 2 * p1 * p * q + p2 * (r * r + 2 * p * p);
      b = q * by + p1 * (r * r + 2 * q * q) + 2 * p2 * p * q;
    }
    return [m[0]! * a + m[1]! * b + m[2]!, m[4]! * b + m[5]!];
  }

  /** The direction that a pixel sees, from the camera. */
  direction(u: number, v: number): Vec {
    const { kind, matrix: m } = this.glass;
    const b = (v - m[5]!) / m[4]!;
    const a = (u - m[2]! - m[1]! * b) / m[0]!;
    // Away from the middle it only grows up to the limit, so halving finds the angle.
    const found = (far: number) => {
      let [low, high] = [0, this.limit];
      for (let i = 0; i < 40; i++) {
        const middle = (low + high) / 2;
        if (this.away(middle) < far) low = middle;
        else high = middle;
      }
      return low;
    };
    const far = Math.hypot(a, b);
    if (far < 1e-9) return [0, 0, 1];
    if (kind === "fisheye") {
      const angle = found(far);
      const by = Math.sin(angle) / far;
      return [a * by, b * by, Math.cos(angle)];
    }
    let [x, y] = [(a * found(far)) / far, (b * found(far)) / far];
    // A lens that sits a little askew moves pixels to one side, which is small and taken off again.
    for (let i = 0; i < 30; i++) {
      const seen = this.pixel([x, y, 1]);
      if (!seen) break;
      const down = (v - seen[1]) / m[4]!;
      [x, y] = [x + (u - seen[0] - m[1]! * down) / m[0]!, y + down];
    }
    return [x, y, 1];
  }
}

/** Where the camera is, and the direction of a ray from it, as seen from the scan. */
export function rayFrom(back: Pose, direction: Vec): { from: Vec; direction: Vec } {
  const from = placed(back, [0, 0, 0]);
  const to = placed(back, direction);
  const way = [to[0] - from[0], to[1] - from[1], to[2] - from[2]] as const;
  const long = Math.hypot(...way);
  return { from, direction: [way[0] / long, way[1] / long, way[2] / long] };
}
