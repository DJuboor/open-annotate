import { expect, it } from "vitest";
import { arrange } from "./arrange";
import { frameAt } from "./clock";

it("shows the frame that was on screen at a time, for cameras with different rates", () => {
  const [fast, late] = [{ fps: 50 }, { fps: 30, at_ms: 2000 }];
  expect([0, 19, 20, 999, 1000].map((ms) => frameAt(fast, ms))).toEqual([0, 0, 1, 49, 50]);
  expect([1999, 2000, 2033, 2034].map((ms) => frameAt(late, ms))).toEqual([-1, 0, 0, 1]);
  // The cursor stands exactly where a frame begins when people go from frame to frame.
  for (let n = 0; n < 500; n++) expect(frameAt(late, 2000 + (n * 1000) / 30)).toBe(n);
});

it("makes cameras as large as the room allows", () => {
  const four = [4 / 3, 4 / 3, 4 / 3, 4 / 3];
  const wide = arrange(four, 1200, 220);
  expect(new Set(wide.map((p) => p.top)).size).toBe(1);
  const tall = arrange(four, 700, 500);
  expect(new Set(tall.map((p) => p.top)).size).toBe(2);
  expect(tall[0]!.width).toBeCloseTo((248 * 4) / 3);
});

it("puts the others beside a large one, without leaving the room or lying over each other", () => {
  const places = arrange([4 / 3, 4 / 3, 16 / 9], 1000, 400, 1);
  const [first, large, last] = places;
  expect(large!.width).toBeGreaterThan(2 * first!.width);
  expect(first!.left).toBeGreaterThan(large!.left + large!.width);
  expect(last!.top).toBeGreaterThan(first!.top + first!.height);
  for (const { left, top, width, height } of places) {
    expect(Math.min(left, top)).toBeGreaterThanOrEqual(0);
    expect(left + width).toBeLessThanOrEqual(1000.01);
    expect(top + height).toBeLessThanOrEqual(400.01);
  }
});
