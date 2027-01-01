import { expect, it } from "vitest";
import { STILL } from "./cuboid";
import { Optics } from "./optics";

const matrix = [700, 0, 640, 0, 710, 360, 0, 0, 1];
const points = [
  [0.5, -0.3, 1],
  [2, 1, 4],
  [-3, 1, 2.5],
] as const;
// What cv2.projectPoints and cv2.fisheye.projectPoints say about these.
const LENSES = {
  five: {
    kind: "pinhole",
    distortion: [-0.3, 0.1, 0.001, -0.002, 0.01],
    seen: [
      [957.098, 166.975],
      [959.75, 522.603],
      [-53.19, 594.743],
    ],
  },
  eight: {
    kind: "pinhole",
    distortion: [0.4, 0.1, 0.001, -0.002, 0.01, 0.7, 0.2, 0.02],
    seen: [
      [957.008, 167.03],
      [959.707, 522.581],
      [33.537, 565.421],
    ],
  },
  fisheye: {
    kind: "fisheye",
    distortion: [0.05, -0.01, 0.002, -0.0003],
    seen: [
      [961.05, 164.618],
      [963.089, 523.852],
      [20.155, 569.567],
    ],
  },
} as const;

it.each(Object.entries(LENSES))("bends lines as OpenCV does, with %s", (_, lens) => {
  const optics = new Optics({ ...lens, matrix, pose: STILL });
  for (const [i, point] of points.entries()) {
    const pixel = optics.pixel(point)!;
    expect(pixel[0]).toBeCloseTo(lens.seen[i]![0], 2);
    expect(pixel[1]).toBeCloseTo(lens.seen[i]![1], 2);
    const [x, y, z] = optics.direction(...pixel);
    expect(x / z).toBeCloseTo(point[0] / point[2], 4);
    expect(y / z).toBeCloseTo(point[1] / point[2], 4);
  }
});

it("does not see what is behind a lens, or where its numbers turn back", () => {
  const straight = new Optics({ kind: "pinhole", distortion: [], matrix, pose: STILL });
  expect(straight.pixel([1, 1, -5])).toBeNull();
  // r (1 - 0.3 r²) grows up to r = 1.05, and would bring things from the side back into the picture.
  const turning = new Optics({ kind: "pinhole", distortion: [-0.3, 0], matrix, pose: STILL });
  expect(turning.pixel([1, 0, 1])).not.toBeNull();
  expect(turning.pixel([1.5, 0, 1])).toBeNull();
  const wide = new Optics({ kind: "fisheye", distortion: [], matrix, pose: STILL });
  expect(wide.pixel([1, 0, -0.1])![0]).toBeCloseTo(640 + 700 * (Math.PI / 2 + Math.atan(0.1)), 3);
});
