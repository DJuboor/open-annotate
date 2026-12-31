import { describe, expect, it } from "vitest";
import { alwaysSame, type Mixup, neighbors, sharedOf, timesOf, type Use } from "./mixups";

const use = (id: string, a = 10, b = 10, both = 10): Use => ({
  question_id: null,
  id,
  name: id,
  color: null,
  a,
  b,
  both,
  looks: [],
});
const mixup = (a: string, b: string, count: number) =>
  ({ question_id: null, a, b, count }) as Mixup;

describe("how often an answer is shared", () => {
  it("counts from both sides", () => {
    expect(sharedOf(use("river", 6, 2, 2))).toBe(0.5);
    expect(timesOf(use("river", 6, 2, 2))).toBe(6);
    expect(sharedOf(use("river", 0, 0, 0))).toBeNull();
  });
  it("finds what somebody always says like the others, and not what is rare", () => {
    const uses = [
      use("river"),
      use("harbor", 30, 30, 30),
      use("beach", 2, 2, 2),
      use("lake", 9, 9, 4),
    ];
    expect(alwaysSame(uses, 5).map((u) => u.id)).toEqual(["harbor", "river"]);
  });
});

describe("neighbors", () => {
  const uses = ["a", "b", "c", "d", "e", "f"].map((id) => use(id));
  it("puts next to each other what is mixed up, the worst first", () => {
    const { mixed, never } = neighbors(uses, [
      mixup("b", "e", 3),
      mixup("a", "d", 9),
      mixup("d", "f", 1),
    ]);
    expect(mixed.map((u) => u.id)).toEqual(["a", "d", "f", "b", "e"]);
    expect(never.map((u) => u.id)).toEqual(["c"]);
  });
  it("keeps a class that one side only missed", () => {
    expect(neighbors(uses, [mixup("c", "-", 2)]).mixed.map((u) => u.id)).toEqual(["c"]);
  });
});
