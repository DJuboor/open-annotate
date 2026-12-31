import { File as RealFile } from "node:buffer";
import { expect, test } from "vitest";
import { listed, textOf } from "./imported";

const categories = [
  { id: 1, name: 'a "quoted" ] name' },
  { id: 2, name: "b", skeleton: [[1, 2]] },
];

test("the categories of a large COCO file are found wherever they stand", async () => {
  const annotations = Array.from({ length: 120_000 }, (_, id) => ({
    id,
    segmentation: [[1, 2, 3]],
  }));
  for (const content of [
    { annotations, categories, info: {} },
    { categories, annotations },
  ]) {
    const file = new RealFile([JSON.stringify(content)], "coco.json") as unknown as File;
    expect(file.size).toBeGreaterThan(4_000_000);
    expect(JSON.parse(await textOf(file))).toEqual({ categories });
  }
});

test("parents of categories become headings where they tell classes apart", () => {
  const category = (name: string, parent: string | null) => ({
    name,
    parent,
    points: [],
    edges: [] as [number, number][],
  });
  const of = (...pairs: [string, string | null][]) =>
    listed(pairs.map(([name, parent]) => category(name, parent)));
  // COCO: a person is a person, a car is a vehicle, and nothing is called "vehicle".
  expect(of(["person", "person"], ["car", "vehicle"], ["bus", "vehicle"])).toEqual([
    { name: "person" },
    { name: "vehicle", kinds: [] },
    { name: "car", parent: 1 },
    { name: "bus", parent: 1 },
  ]);
  expect(of(["fruit", "none"], ["apple", "fruit"])).toEqual([
    { name: "fruit" },
    { name: "apple", parent: 0 },
  ]);
  expect(of(["car", "object"], ["bus", "object"])).toEqual([{ name: "car" }, { name: "bus" }]);
});
