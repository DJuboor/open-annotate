import { expect, it } from "vitest";
import { extentOf, offset, pageAt, stack } from "./layout";

const sizes = [
  [600, 800],
  [800, 600],
  [600, 800],
] as const;
const tops = stack(sizes);

it("finds the page at a height", () => {
  expect(tops).toEqual([0, 814, 1428, 2242]);
  expect([-5, 0, 813, 814, 1427, 1428, 9999].map((y) => pageAt(tops, y))).toEqual([
    0, 0, 0, 1, 1, 2, 2,
  ]);
});

it("knows where pages are from another one", () => {
  expect(offset(sizes, tops, 0, 1)).toEqual([-100, 814]);
  expect(offset(sizes, tops, 1, 0)).toEqual([100, -814]);
  expect(extentOf(sizes, tops, 1)).toEqual({ x0: 0, y0: -814, x1: 800, y1: 1414 });
});
