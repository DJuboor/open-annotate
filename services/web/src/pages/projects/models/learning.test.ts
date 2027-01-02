import { expect, test } from "vitest";
import { couldFinish, gain, isShown, isWorthIt, type Learned, outlook, smooth } from "./learning";

const at = (answers: number, compared: number, right: number) => ({ answers, compared, right });

test("a place with few answers is taken with its neighbors", () => {
  const places = smooth([at(50, 10, 1), at(60, 50, 40), at(70, 100, 90)]);
  expect(places[0]).toEqual({ answers: 50, compared: 60, share: 41 / 60 });
  expect(places[2]).toEqual({ answers: 70, compared: 100, share: 0.9 });
});

test("it says whether more answers are worth it", () => {
  const curve = (...rights: number[]) => smooth(rights.map((r, i) => at(50 * 2 ** i, 100, r)));
  expect(outlook(curve(60))).toMatch(/Too early/);
  expect(gain(curve(60, 70, 85))?.by).toBeCloseTo(0.15);
  expect(outlook(curve(60, 70, 85))).toMatch(/Still getting better/);
  expect(outlook(curve(60, 90, 91))).toMatch(/Hardly/);
  expect(outlook(curve(60, 90, 80))).toMatch(/Worse/);
  // From 72% to 76% may be chance when so few were compared.
  expect(outlook([at(400, 65, 47), at(880, 111, 84)].map((p) => smooth([p])[0]!))).toMatch(/early/);
});

test("where people mark things, it shows once it has learned or can", () => {
  const found = { can_learn: true, needed: 50, finished: 49, problem: null, questions: [] };
  const shows = (now: object, marks = true) =>
    isShown({ ...found, ...now } as unknown as Learned, marks);
  expect(shows({})).toBe(false);
  expect(shows({ finished: 50 })).toBe(true);
  expect(shows({ finished: 100, problem: "Everybody answers the same" })).toBe(false);
  expect(shows({ finished: 100, questions: [{ id: "kind" }] })).toBe(true);
  expect(shows({}, false)).toBe(true);
});

test("the overview speaks of it only when it saves real work", () => {
  const rest = { open: 5173, share: 0.9578, agreed: 257, compared: 263 };
  const found = { rest, asks_first: false, proposes: false } as Learned;
  expect(couldFinish(found)).toBe(4900);
  expect(isWorthIt(found)).toBe(true);
  expect(isWorthIt({ ...found, proposes: true })).toBe(false);
  expect(isWorthIt({ ...found, rest: { ...rest, open: 40 } })).toBe(false);
  expect(isWorthIt({ ...found, rest: null })).toBe(false);
});
