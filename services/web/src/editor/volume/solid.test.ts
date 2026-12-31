import { expect, it } from "vitest";
import { Bitmap } from "../canvas/mask";
import type { Label } from "../types";
import type { Header } from "./copy";
import { solidOf } from "./solid";

it("shows a mask with its size in millimeters, with room around it", () => {
  const bitmap = new Bitmap(100, 80);
  const square = [[10, 20], [30, 20], [30, 50], [10, 50]] as const; // biome-ignore format: a ring
  bitmap.fill([square], 1);
  const keyframes = [4, 5, 6].map((frame) => ({ frame, shape: bitmap.toMask()! }));
  const label = { id: "a", class_id: "x", kind: "mask", data: { keyframes, end_frame: 6 } };
  const header = { width: 100, height: 80, slices: 9, spacing: [0.5, 0.5, 5] } as Header;
  const solid = solidOf([label as unknown as Label], header, () => [200, 100, 0])!;
  expect(solid.size).toEqual([22, 32, 5]);
  expect(solid.sides).toEqual([11, 16, 25]);
  const filled = solid.cells.filter((v, i) => i % 4 === 3 && v === 255).length;
  expect(filled).toBe(20 * 30 * 3);
  expect(solidOf([], header, () => [0, 0, 0])).toBeNull();
});
