import { expect, test } from "vitest";
import { mirrored, PRESETS, toggleLine } from "./skeletons";

test("the points to start from have ids of their own and lines between them", () => {
  expect(PRESETS.map((p) => p.make()).map((s) => [s.points.length, s.edges?.length])).toEqual([
    [17, 19],
    [21, 20],
    [5, 0],
  ]);
  for (const { make } of PRESETS) {
    const { points, edges } = make();
    const ids = new Set(points.map((p) => p.id));
    expect(ids.size).toBe(points.length);
    expect(edges!.flat().every((id) => ids.has(id))).toBe(true);
  }
});

test("mirroring adds the other side once, with its lines", () => {
  const half = {
    points: [
      { id: "neck", name: "Neck", x: 0.5, y: 0.2 },
      { id: "ls", name: "Left shoulder", x: 0.7, y: 0.3 },
      { id: "le", name: "Left elbow", x: 0.8, y: 0.5 },
    ],
    edges: [
      ["neck", "ls"],
      ["ls", "le"],
    ] as [string, string][],
  };
  const { skeleton, added } = mirrored(half);
  expect(added).toBe(2);
  expect(skeleton.points.map((p) => [p.name, p.x])).toEqual([
    ["Neck", 0.5],
    ["Left shoulder", 0.7],
    ["Right shoulder", 0.3],
    ["Left elbow", 0.8],
    ["Right elbow", 0.2],
  ]);
  expect(skeleton.edges).toContainEqual(["neck", "right_shoulder"]);
  expect(skeleton.edges).toContainEqual(["right_shoulder", "right_elbow"]);
  expect(mirrored(skeleton).added).toBe(0);
});

test("a second line between two points takes the first away", () => {
  const one = toggleLine({ points: [], edges: [["a", "b"]] }, "b", "a");
  expect(one.edges).toEqual([]);
});
