import { expect, test } from "vitest";
import {
  atLeast,
  type FirstPass,
  mayDiffer,
  nextTo,
  ofHundred,
  outcome,
  type Point,
  runOf,
  sure,
  wilsonLow,
  wrong,
} from "./words";

test("shares are never made to look better than they are", () => {
  expect([ofHundred(0.968), ofHundred(0.999), ofHundred(1), ofHundred(0.001)]).toEqual([
    97, 99, 100, 1,
  ]);
  expect([atLeast(0.9499), atLeast(0.95), atLeast(0.29)]).toEqual([94, 95, 29]);
  expect([sure(0.9349), sure(0.997), sure(0.9995), sure(1), sure(0.99)]).toEqual([
    "93%",
    "99.7%",
    "99.95%",
    "100%",
    "99%",
  ]);
});

test("the interval is the one of the server", () => {
  expect(wilsonLow(95, 100)).toBeCloseTo(0.888, 3); // as tests/test_firstpass.py has it
  expect(wilsonLow(73, 73)).toBeGreaterThan(0.95);
  expect(wilsonLow(72, 72)).toBeLessThan(0.95);
});

test("how many may differ", () => {
  expect(mayDiffer(72, 0.95)).toBe(-1);
  expect(mayDiffer(100, 0.95)).toBe(0);
  const n = mayDiffer(300, 0.95);
  expect(wilsonLow(300 - n, 300)).toBeGreaterThanOrEqual(0.95);
  expect(wilsonLow(299 - n, 300)).toBeLessThan(0.95);
});

test("how many items would be wrong", () => {
  const point = {
    threshold: 0.9,
    share: 0.5,
    open: 1000,
    finishes: 950,
    compared: 100,
    agreed: 97,
    low: 0.915,
    high: 0.99,
  };
  expect(wrong(1000, point)).toEqual({ expected: 30, most: 85 });
});

test("a run is a name and a time", () => {
  expect(runOf("My · model · 2026-12-26 10:00:00 UTC")).toEqual({
    name: "My · model",
    at: "2026-12-26T10:00:00Z",
  });
  expect(runOf("import")).toEqual({ name: "import", at: null });
});

test("what happens to the open items adds up, with those that have no answer yet", () => {
  const point = { share: 0.6, open: 100, finishes: 95 } as Point;
  const found = { open: 150, unanswered: 1000 } as FirstPass;
  const all = outcome(found, point, 5);
  expect(all).toEqual({ finishes: 665, checked: 35, left: 450, open: 1150, isEstimate: true });
  expect(all.finishes + all.checked + all.left).toBe(all.open);
  expect(outcome({ ...found, unanswered: 0 }, point, 5)).toEqual({
    finishes: 95,
    checked: 5,
    left: 50,
    open: 150,
    isEstimate: false,
  });
});

test("examples start at the handle and leave out what people would get", () => {
  const examples = [
    { sureness: 0.99, is_right: false },
    { sureness: 0.9, is_right: true },
    { sureness: 0.8, is_right: false },
    { sureness: 0.5, is_right: false },
  ] as FirstPass["examples"];
  expect(nextTo(examples, 0.8, false).map((e) => e.sureness)).toEqual([0.8, 0.99]);
  expect(nextTo(examples, 0.95, true)).toEqual([]);
});
