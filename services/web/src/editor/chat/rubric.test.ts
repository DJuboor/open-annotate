import { describe, expect, it } from "vitest";
import {
  added,
  changed,
  drafted,
  moved,
  pasted,
  reachable,
  readRubric,
  tagsFor,
  tagsIn,
  tellsNothing,
  type Written,
  without,
  withTag,
} from "./rubric";

const one = (id: string, more: Partial<Written> = {}): Written => ({
  id,
  criterion: `Says ${id}`,
  points: 1,
  tags: [],
  ...more,
});
const ids = (rubric: Written[]) => rubric.map((c) => c.id).join("");

describe("a rubric that somebody writes", () => {
  it("moves, adds and removes criteria", () => {
    const rubric = [one("a"), one("b"), one("c")];
    expect(ids(moved(rubric, "a", 1))).toBe("bac");
    expect(ids(moved(rubric, "a", -1))).toBe("abc");
    expect(ids(added(rubric, "a", [one("x")]))).toBe("axbc");
    expect(ids(added(rubric, null, [one("x")]))).toBe("abcx");
    expect(ids(without(rubric, "b"))).toBe("ac");
  });

  it("forgets who meets a criterion when its words change, and not when its points do", () => {
    const rubric = [one("a", { met_by: ["r"], suggested: true })];
    expect(changed(rubric, "a", { points: 7 })).toEqual([
      one("a", { points: 7, met_by: ["r"], suggested: true }),
    ]);
    expect(changed(rubric, "a", { criterion: "Says b" })).toEqual([
      one("a", { criterion: "Says b" }),
    ]);
    expect(changed(rubric, "a", { suggested: false })).toEqual([one("a", { met_by: ["r"] })]);
  });

  it("puts a draft below, as suggestions, without what is there already", () => {
    const found = drafted([one("a")], [one("1", { criterion: "says A " }), one("2")]);
    expect(found.map((c) => [c.criterion, !!c.suggested])).toEqual([
      ["Says a", false],
      ["Says 2", true],
    ]);
  });

  it("counts every criterion of a label that only a model made as suggested", () => {
    expect(readRubric([{ id: "a", criterion: "Says a" }], true)).toEqual([
      one("a", { suggested: true }),
    ]);
    expect(readRubric(undefined, false)).toEqual([]);
  });

  it("reads a list that somebody has already", () => {
    const rubric = pasted("+5 Names a source\n\nIs rude (-3)");
    expect(rubric.map((c) => [c.criterion, c.points])).toEqual([
      ["Names a source", 5],
      ["Is rude", -3],
    ]);
    expect(reachable(rubric)).toBe(5);
  });

  it("completes tags after the last comma", () => {
    const known = ["storage", "harm", "stomach"];
    expect(tagsIn(" storage, harm,, harm ")).toEqual(["storage", "harm"]);
    expect(tagsFor("storage, ", known)).toEqual(["harm", "stomach"]);
    expect(tagsFor("harm, sto", known)).toEqual(["storage", "stomach"]);
    expect(withTag("harm, sto", "storage")).toBe("harm, storage");
  });

  it("says when a criterion does not tell the responses apart", () => {
    expect(tellsNothing(one("a", { met_by: ["x", "y"] }), 2)).toMatch(/^All do/);
    expect(tellsNothing(one("a", { met_by: [] }), 2)).toMatch(/^None does/);
    expect(tellsNothing(one("a", { met_by: ["x"] }), 2)).toBeNull();
    expect(tellsNothing(one("a"), 2)).toBeNull();
  });
});
