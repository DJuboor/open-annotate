import { describe, expect, it } from "vitest";
import {
  fastAndWrong,
  inObjects,
  inParts,
  measuresFor,
  median,
  quantile,
  sureRange,
  timeOf,
  tooAlike,
  workTime,
} from "./words";

type Person = Parameters<typeof fastAndWrong>[0][number];
const person = (minutes: number | null, gold: number | null, tasks = 20) =>
  ({ median_task_ms: minutes && minutes * 60_000, gold_score: gold, gold_count: tasks }) as Person;

describe("tooAlike", () => {
  type Pair = Parameters<typeof tooAlike>[0][number];
  const pair = (agreement: number, item_count = 30) => ({ agreement, item_count }) as Pair;
  const usual = [pair(0.2), pair(0.28), pair(0.28), pair(0.4)];
  it("names two people who agree 89% where 28% is usual", () => {
    const copy = pair(0.89);
    expect(tooAlike([...usual, copy])).toEqual([{ pair: copy, usual: 0.28 }]);
  });
  it("leaves out good pairs, few tasks, and people who all agree", () => {
    expect(tooAlike([...usual, pair(0.6)])).toEqual([]);
    expect(tooAlike([...usual, pair(0.95, 6)])).toEqual([]);
    expect(tooAlike([pair(0.9), pair(0.92), pair(0.9), pair(1)])).toEqual([]);
  });
});

describe("fastAndWrong", () => {
  const others = [person(5, 0.95), person(6, 0.97), person(4, 0.94)];
  it("names who is much faster than the others and less often right", () => {
    const hasty = person(2, 0.8);
    expect(fastAndWrong([...others, hasty])).toEqual([{ person: hasty, others: 5 * 60_000 }]);
  });
  it("says nothing about good work, slow work, or few gold tasks", () => {
    expect(fastAndWrong([...others, person(2, 0.95)])).toEqual([]);
    expect(fastAndWrong([...others, person(9, 0.5)])).toEqual([]);
    expect(fastAndWrong([...others, person(2, 0.5, 6)])).toEqual([]);
    expect(fastAndWrong([person(2, 0.5), person(6, 0.9)])).toEqual([]);
  });
});

describe("measuresFor", () => {
  const of = (gold: number, decided: number, agreed: number) =>
    ({
      gold_score: gold ? 0.9 : null,
      gold_count: gold,
      accepted_first_time: decided ? 0.8 : null,
      decided_count: decided,
      agreement: agreed ? 0.7 : null,
      agreement_count: agreed,
    }) as Person;
  it("takes known answers when they cover enough of the team", () => {
    const { usable, best } = measuresFor([of(20, 0, 30), of(12, 0, 30), of(0, 0, 30)]);
    expect(usable).toEqual(["gold", "agreement"]);
    expect(best).toBe("gold");
  });
  it("takes another when few people did gold tasks, and none without enough tasks", () => {
    expect(measuresFor([of(20, 0, 30), of(2, 0, 30), of(0, 0, 30)]).best).toBe("agreement");
    expect(measuresFor([of(3, 4, 5)])).toEqual({ usable: [], best: null });
  });
});

describe("small numbers", () => {
  it("finds the median and ignores what is not known", () => {
    expect(median([3, null, 1, 2])).toBe(2);
    expect(median([null])).toBeNull();
  });
  it("finds the middle half of a team", () => {
    expect([0.25, 0.75].map((q) => quantile([5, 1, 3, 2, 4], q))).toEqual([2, 4]);
    expect(quantile([1, 2], 0.25)).toBe(1.25);
  });
  it("is surer after more tasks, and stays between 0 and 1", () => {
    const [few, many] = [sureRange(0.9, 10), sureRange(0.9, 1000)];
    expect(few[1] - few[0]).toBeGreaterThan(many[1] - many[0]);
    expect(few[0]).toBeCloseTo(0.596, 2);
    expect(sureRange(1, 5)[1]).toBe(1);
  });
  it("loses nothing when days are added up", () => {
    const parts = inParts(Array.from({ length: 91 }, () => 2));
    expect(parts.length).toBeLessThanOrEqual(40);
    expect(parts.reduce((a, b) => a + b, 0)).toBe(182);
    expect(inParts([1, 2])).toEqual([1, 2]);
  });
});

describe("timeOf", () => {
  it("counts in minutes when no day has an hour", () => {
    expect(timeOf([90_000, 1_800_000])).toMatchObject({ unit: "Minutes", values: [1.5, 30] });
    const long = timeOf([5_400_000, 36_000_000]);
    expect(long).toMatchObject({ unit: "Hours", values: [1.5, 10] });
    expect(long.values.map(long.format)).toEqual(["1.5", "10"]);
  });
});

describe("workTime", () => {
  it("never drops the minutes", () => {
    expect([150_000, 7_500_000, 446_700_000].map(workTime)).toEqual([
      "3 min",
      "2 h 05 min",
      "124 h 05 min",
    ]);
  });
});

describe("inObjects", () => {
  const of = (
    a_count: number,
    b_count: number,
    matched: number,
    overlap: number | null,
    turned = 0,
    value_count = 0,
  ) =>
    inObjects({ a_count, b_count, matched, overlap, turned, value_count } as Parameters<
      typeof inObjects
    >[0]);
  it("says how many are the same, and how much when that is not all", () => {
    expect(of(0, 2, 0, null)).toBe("");
    expect(of(1, 2, 0, null)).toBe(", none of them the same");
    expect(of(5, 4, 3, 0.812)).toBe(", 3 the same, 81% alike");
    expect(of(2, 2, 2, 0.7)).toBe(", the same ones, 70% alike");
    expect(of(2, 2, 2, 1, 1)).toBe(", the same ones, one faces the other way");
    expect(of(20, 20, 20, 1, 0, 2)).toBe(", the same ones, but 2 values differ");
  });
});
