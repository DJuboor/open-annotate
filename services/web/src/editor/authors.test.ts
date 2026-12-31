import { expect, test } from "vitest";
import type { Schemas } from "@/api/client";
import { authorsIn, toLookAgain } from "./authors";

type LabelSet = Schemas["LabelSet"];

const answer = (value: string, id = value) =>
  ({
    id,
    kind: "answer",
    class_id: "kind",
    data: { value },
    attributes: {},
  }) as unknown as LabelSet["annotations"][number];
const set = (name: string, value: string, more: Partial<LabelSet> = {}) =>
  ({
    assignment_id: name,
    stage: "annotate",
    state: "submitted",
    origin: null,
    annotations: [answer(value, name)],
    ...more,
  }) as LabelSet;
const names = (sets: LabelSet[]) => sets.map((s) => s.assignment_id);

test("work goes back to those who said something else than the reviewer", () => {
  const sets = [
    set("chloe", "river"),
    set("dmitri", "highway"),
    set("lena", "river"),
    set("a model", "forest", { stage: "suggest" }),
    set("an earlier reviewer", "forest", { stage: "review" }),
  ];
  const authors = authorsIn(sets);
  expect(names(authors)).toEqual(["chloe", "dmitri", "lena"]);
  expect(names(toLookAgain(authors, [answer("river")]))).toEqual(["dmitri"]);
  expect(names(toLookAgain(authors, [answer("forest")]))).toEqual(names(authors));
});

test("the same boxes are the same, whatever their ids are", () => {
  const box = (id: string, x: number, data: object = {}) =>
    ({
      id,
      kind: "bbox",
      class_id: "car",
      data: { x, y: 1, w: 2, h: 3, ...data },
      attributes: {},
    }) as unknown as LabelSet["annotations"][number];
  const drawn = set("chloe", "", { annotations: [box("1", 5), box("2", 9)] });
  const other = set("dmitri", "", { annotations: [box("3", 5)] });
  const now = [box("8", 9, { rotation: null }), box("9", 5)];
  expect(names(toLookAgain([drawn, other], now))).toEqual(["dmitri"]);
});
