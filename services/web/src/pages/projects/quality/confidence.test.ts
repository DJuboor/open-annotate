import { describe, expect, it } from "vitest";
import { bestBalance, bySureness, curveOf, firstWith, modesty, scoresAt } from "./confidence";

/** Suggestions as [confidence in hundredths, right]. */
function scored(suggestions: [number, boolean][], support: number) {
  const from = (rows: [number, boolean][]) =>
    Array.from({ length: 101 }, (_, i) => rows.filter(([c]) => c >= i).length);
  return {
    suggested_from: from(suggestions),
    hits_from: from(suggestions.filter(([, right]) => right)),
    support,
  };
}
const CARS = scored(
  [
    [90, true],
    [80, true],
    [60, false],
    [40, true],
    [20, false],
  ],
  4,
);
const DOGS = scored([[70, false]], 1);

describe("curveOf", () => {
  it("adds up classes and says nothing without confidences", () => {
    const both = curveOf([CARS, DOGS, { support: 9 }])!;
    expect(scoresAt(both, 0.7)).toEqual({ precision: 2 / 3, recall: 2 / 5, f1: 4 / 8 });
    expect(curveOf([{ support: 9 }])).toBeNull();
  });
});

describe("choosing a confidence", () => {
  const cars = curveOf([CARS])!;
  it("has no precision where nothing is suggested", () => {
    expect(scoresAt(cars, 1)).toEqual({ precision: null, recall: 0, f1: 0 });
  });
  it("finds the best balance, and the first that is right often enough", () => {
    expect(bestBalance(cars)).toBe(0.4); // 3 of 4 right, 3 of 4 found
    expect(firstWith(cars, 0.95)).toBe(0.61);
    expect(firstWith(curveOf([DOGS])!, 0.5)).toBeNull();
  });
});

describe("bySureness", () => {
  it("counts each suggestion in one step, those with a confidence of 1 in the last", () => {
    // 10 suggestions with 0.55, 4 of them right, and 5 with 1.0, all right.
    const from = (sure: number, least: number) => (sure >= least ? 1 : 0);
    const each = (a: number, b: number) =>
      Array.from({ length: 101 }, (_, i) => a * from(55, i) + b * from(100, i));
    const steps = bySureness({ suggested: each(10, 5), hits: each(4, 5), support: 20 });
    expect(steps).toEqual([
      { from: 0.5, to: 0.6, count: 10, right: 0.4 },
      { from: 0.9, to: 1, count: 5, right: 1 },
    ]);
    expect(modesty(steps)).toBeCloseTo((10 * -0.15 + 5 * 0.05) / 15);
    expect(modesty([])).toBe(0);
  });
});
