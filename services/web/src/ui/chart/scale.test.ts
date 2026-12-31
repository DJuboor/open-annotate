import { expect, test } from "vitest";
import { everyNth, nearest, niceTicks, ticksBetween, withRoom } from "./scale";

test("axes have round numbers that reach the largest value", () => {
  expect(niceTicks(173)).toEqual([0, 50, 100, 150, 200]);
  expect(niceTicks(7)).toEqual([0, 2, 4, 6, 8]);
  expect(niceTicks(0.31)).toEqual([0, 0.1, 0.2, 0.3, 0.4]);
  expect(niceTicks(1_000_000)).toEqual([0, 250_000, 500_000, 750_000, 1_000_000]);
  expect(niceTicks(0)).toEqual([0, 1]);
  expect(niceTicks(1, 4, true)).toEqual([0, 1]);
  expect(niceTicks(10, 4, true)).toEqual([0, 3, 6, 9, 12]);
  expect(ticksBetween([0.52, 1])).toEqual([0.6, 0.7, 0.8, 0.9, 1]);
});

test("the last day always has a name", () => {
  expect(everyNth(30, 6)).toEqual([4, 9, 14, 19, 24, 29]);
  expect(everyNth(3, 6)).toEqual([0, 1, 2]);
  expect(everyNth(0, 6)).toEqual([]);
});

test("a narrow chart names fewer days, and always the last", () => {
  const days = [0, 1, 2, 3, 4].map((at) => ({ at, name: "Dec 26" }));
  const named = (width: number) => withRoom(days, (v) => v * width).map((d) => d.at);
  expect(named(80)).toEqual([0, 1, 2, 3, 4]);
  expect(named(30)).toEqual([0, 2, 4]);
});

test("the pointer snaps to the closest position", () => {
  expect([-5, 4, 6, 14, 99].map((x) => nearest([0, 10, 20], x))).toEqual([0, 0, 1, 1, 2]);
});
