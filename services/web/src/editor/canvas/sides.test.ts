import { expect, it } from "vitest";
import type { Payloads, Skeleton } from "../types";
import { sideOf, swapped } from "./sides";

const joint = (id: string, name = id) => ({ id, name });
const skeleton = {
  points: [joint("nose"), joint("left_eye"), joint("right_eye"), joint("p3", "Left hip")],
  edges: [],
} as unknown as Skeleton;

it("reads the side of a joint from its id or its name", () => {
  const sides = [joint("left_eye"), joint("p3", "Right hip"), joint("l_hand"), joint("collar")];
  expect(sides.map(sideOf)).toEqual(["left", "right", "left", null]);
});

it("swaps the joints that have a counterpart, also when only one of them is there", () => {
  const points = { nose: [1, 1, 2], left_eye: [2, 2, 1], p3: [3, 3, 2] };
  const data = { points } as unknown as Payloads["keypoints"];
  expect(swapped(data, skeleton)?.points).toEqual({
    nose: [1, 1, 2],
    right_eye: [2, 2, 1],
    p3: [3, 3, 2],
  });
  expect(swapped({ points: { nose: [1, 1, 2] } }, skeleton)).toBeNull();
});
