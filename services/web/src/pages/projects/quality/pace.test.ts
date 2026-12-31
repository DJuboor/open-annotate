import { describe, expect, it } from "vitest";
import { daysFrom, onward } from "./pace";

describe("daysFrom", () => {
  it("counts over months, also backwards", () => {
    expect(daysFrom("2026-12-26", "2027-01-05")).toBe(10);
    expect(daysFrom("2026-12-26", "2026-12-25")).toBe(-1);
  });
});

describe("onward", () => {
  const days = Array.from({ length: 30 }, (_, i) => i);
  it("goes from what is done today to the end", () => {
    expect(onward({ days: days.length, done: 80, total: 100, until: 6 })).toEqual({
      last: 35,
      from: 80,
      to: 100,
      arrives: true,
    });
  });
  it("leaves the chart when the end is far away, and says so", () => {
    const line = onward({ days: 30, done: 100, total: 1000, until: 300 });
    expect(line.arrives).toBe(false);
    expect(line.last).toBe(49);
    expect(line.to).toBeCloseTo(160);
  });
});
