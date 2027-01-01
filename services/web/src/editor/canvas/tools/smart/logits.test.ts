import { describe, expect, it } from "vitest";
import { maskOf, measure } from "../../mask";
import {
  closeSides,
  fill,
  fillHoles,
  isCutOff,
  isIn,
  likeness,
  type Prompt,
  rank,
  reachOf,
  SIDE,
  withoutSpecks,
} from "./logits";

const WHOLE = { x0: 0, y0: 0, x1: 1024, y1: 512 };
const nothing: Prompt = { points: [], box: null };

/** What a model would say about a disk, in cells of the grid. */
function disk(
  cx: number,
  cy: number,
  radius: number,
  into = new Float32Array(SIDE * SIDE).fill(-9),
) {
  for (let i = 0; i < into.length; i++) {
    const d = radius - Math.hypot((i % SIDE) + 0.5 - cx, Math.floor(i / SIDE) + 0.5 - cy);
    into[i] = Math.max(into[i]!, d);
  }
  return into;
}

describe("masks from the model", () => {
  it("puts edges where they are in the picture, smooth between the cells", () => {
    const mask = maskOf(fill(disk(100, 60, 20), WHOLE, 1024, 512), 1024, 512)!;
    const { bounds, area } = measure(mask);
    expect(Math.abs(bounds.x0 - 320)).toBeLessThanOrEqual(1);
    expect(Math.abs(bounds.x1 - 480)).toBeLessThanOrEqual(1);
    expect(Math.abs(bounds.y0 - 80)).toBeLessThanOrEqual(1);
    expect(Math.abs(bounds.y1 - 160)).toBeLessThanOrEqual(1);
    expect(area / (Math.PI * 80 * 40)).toBeCloseTo(1, 2);
  });

  it("goes to the edge of the picture, and stays inside a region", () => {
    const full = new Float32Array(SIDE * SIDE).fill(3);
    expect(measure(maskOf(fill(full, WHOLE, 1024, 512), 1024, 512)!).area).toBe(1024 * 512);
    const region = { x0: 100, y0: 50, x1: 300, y1: 150 };
    expect(measure(maskOf(fill(full, region, 1024, 512), 1024, 512)!).bounds).toEqual(region);
    expect(isCutOff(full, WHOLE, 1024, 512)).toBe(false);
    expect(isCutOff(full, region, 1024, 512)).toBe(true);
  });

  it("closes the gap that the model leaves at a side of the picture", () => {
    const grid = disk(100, 226, 28); // ends two cells above the lower side
    const bottomOf = (region: typeof WHOLE) =>
      measure(maskOf(fill(closeSides(grid, region, 1024, 512), region, 1024, 512), 1024, 512)!)
        .bounds.y1;
    expect(bottomOf(WHOLE)).toBe(512);
    expect(bottomOf({ ...WHOLE, y1: 400 })).toBeLessThan(400);
  });

  it("compares a close look with one from further away", () => {
    const part = { x0: 256, y0: 64, x1: 512, y1: 192 }; // a quarter as wide and as high
    const far = disk(100, 64, 10);
    expect(likeness(disk(144, 128, 40), part, far, WHOLE)).toBeGreaterThan(0.9);
    expect(likeness(disk(144, 128, 60), part, far, WHOLE)).toBeLessThan(0.6);
  });

  it("removes specks and pinholes, except where somebody pointed", () => {
    const grid = disk(200, 200, 2, disk(100, 100, 30));
    grid[100 * SIDE + 95] = -9;
    const area = (prompt: Prompt) => {
      const filled = fill(fillHoles(grid, prompt, WHOLE), WHOLE, 1024, 512);
      return measure(maskOf(withoutSpecks(filled, prompt), 1024, 512)!).area;
    };
    const whole = measure(maskOf(fill(disk(100, 100, 30), WHOLE, 1024, 512), 1024, 512)!).area;
    expect(area(nothing)).toBe(whole);
    expect(area({ points: [[800, 400, true]], box: null })).toBeGreaterThan(whole);
    expect(area({ points: [[95.5 * 4, 100.5 * 2, false]], box: null })).toBeLessThan(whole);
  });

  it("prefers the whole over a part that is hardly better, and what agrees with the points", () => {
    const [part, whole] = [disk(100, 100, 12), disk(100, 100, 40)];
    const both = new Float32Array([...part, ...whole]);
    // A cell that only the whole has tells them apart. Comparing all cells takes seconds.
    const names = (found: Float32Array[]) =>
      found.map((cells) => (cells[100 * SIDE + 130]! > 0 ? "whole" : "part"));
    const at = (x: number, y: number) => [x * 4, y * 2, true] as const;
    const one: Prompt = { points: [at(100, 100)], box: null };
    expect(names(rank(both, [0.9, 0.8], one, WHOLE))).toEqual(["whole", "part"]);
    expect(names(rank(both, [0.9, 0.6], one, WHOLE))).toEqual(["part", "whole"]);
    const two: Prompt = { points: [at(100, 100), at(125, 100)], box: null };
    expect(names(rank(both, [0.9, 0.6], two, WHOLE))[0]).toBe("whole");
    const reach = reachOf([part, whole]);
    expect(isIn(reach, [130 * 4, 100 * 2], WHOLE)).toBe(true);
    expect(isIn(reach, [180 * 4, 100 * 2], WHOLE)).toBe(false);
  });
});
