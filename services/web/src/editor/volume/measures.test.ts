import { expect, test } from "vitest";
import type { Header } from "./copy";
import { diametersOf } from "./measures";

const header = { width: 512, height: 512, slices: 9, spacing: [0.5, 0.5, 2] } as Header;
const skeleton = {
  points: ["a", "b", "c", "d"].map((id) => ({ id, name: id })),
  edges: [
    ["a", "b"],
    ["c", "d"],
  ] as [string, string][],
};

test("two diameters have their lengths in millimeters, the first one before the second is there", () => {
  const points = { a: [0, 0, 2], b: [60, 80, 2] } as Record<string, [number, number, 2]>;
  expect(diametersOf({ points }, header, skeleton)).toBe("50 mm");
  const both = { points: { ...points, c: [10, 50, 2], d: [50, 20, 2] } } as never;
  expect(diametersOf(both, header, skeleton)).toBe("50 × 25 mm");
  const body = { ...skeleton, edges: [["a", "b"], ["b", "c"]] as [string, string][] }; // biome-ignore format: short
  expect(diametersOf(both, header, body)).toBe("");
});
