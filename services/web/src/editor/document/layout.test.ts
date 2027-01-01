import { expect, it } from "vitest";
import type { Label } from "../types";
import { extentOf, offset, ordered, pageAt, stack } from "./layout";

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

it("lists two columns as they are read, where somebody said how, and otherwise by place", () => {
  const blocks = [
    ["number", 300, 780, 0],
    ["right, above", 320, 100, 0],
    ["left, below", 40, 400, 0],
    ["left, above", 40, 100, 0],
    ["next page", 40, 100, 1],
    ["title", 40, 20, 0],
  ] as const;
  const labels = new Map(
    blocks.map(([id, , , page]) => [id, { id, kind: "bbox", data: { page } } as unknown as Label]),
  );
  const placeOf = ({ id }: Label) => {
    const [, x, y] = blocks.find(([name]) => name === id)!;
    return { x0: x, y0: y, x1: x + 200, y1: y + 12 };
  };
  const names = (...chains: string[][]) => ordered(labels, placeOf, chains).map((l) => l.id);
  const around = (...text: string[]) => ["title", ...text, "number", "next page"];
  expect(names()).toEqual(around("left, above", "right, above", "left, below"));
  const chain = ["left, above", "left, below", "right, above", "next page"];
  expect(names(chain)).toEqual(around("left, above", "left, below", "right, above"));
});
