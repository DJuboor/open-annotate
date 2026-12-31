import { describe, expect, it } from "vitest";
import type { Keyframe } from "../types";
import { spansOf } from "./follow";

const shape = { size: [4, 4], counts: "" } as unknown as Keyframe["shape"];
const stack = (painted: number[], followed: number[] = []) =>
  new Map<number, Keyframe>([
    ...painted.map((frame) => [frame, { frame, shape }] as const),
    ...followed.map((frame) => [frame, { frame, shape, computed: "followed" }] as const),
  ]);

describe("what is followed", () => {
  it("goes on past both ends, and between slices that are far apart", () => {
    const wanted = [{ from: 10, to: 30 }, { from: 30, way: 1 }, { from: 5, way: -1 }]; // biome-ignore format: a list
    expect(spansOf(stack([5, 10, 30]))).toEqual(wanted);
  });

  it("starts again only from a slice that was corrected", () => {
    const slices = stack([10, 13], [11, 12, 14, 15]);
    expect(spansOf(slices, 13)).toEqual([{ from: 13, way: 1 }]);
  });

  it("goes on from a slice that was drawn past the end, and not from one at the end", () => {
    const slices = stack([10, 14], [11, 12, 13]);
    expect(spansOf(slices, 14)).toEqual([]);
    expect(spansOf(slices, 14, true)).toEqual([{ from: 14, way: 1 }]);
  });
});
