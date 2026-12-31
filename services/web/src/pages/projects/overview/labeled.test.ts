import { expect, test } from "vitest";
import type { Schemas } from "@/api/client";
import { labeled, tailInWords } from "./labeled";

const schema: Schemas["LabelSchema"] = {
  classes: [
    { id: "vehicle", name: "Vehicle", color: "#000000", kinds: [] },
    { id: "car", name: "Car", color: "#0000ff", kinds: ["bbox"], parent: "vehicle" },
    { id: "bus", name: "Bus", color: "#ff0000", kinds: ["bbox"], parent: "vehicle" },
  ],
  relations: [{ id: "tows", name: "Tows" }],
  questions: [
    { id: "ok", title: "Correct?", type: "boolean" },
    { id: "why", title: "Why?", type: "multiselect", options: [{ id: "blur", name: "Blurry" }] },
    { id: "note", title: "Note", type: "text" },
    { id: "humor", title: "Humor", type: "number" },
    { id: "tone", title: "Tone", type: "rating" },
  ],
};
const used = (class_id: string, count: number, value: string | null = null) => ({
  class_id,
  value,
  count,
  task_count: count,
  name: "",
  color: null,
});

test("labels are sorted into classes, relations and answers, each with a way to its items", () => {
  const classes = [
    used("car", 12),
    used("tows", 3),
    used("ok", 4, "true"),
    used("ok", 1, "false"),
    used("why", 2, "blur"),
    used("note", 5),
    used("humor", 2),
  ];
  const numbers = [{ question_id: "humor", mean: 0.5, low: 0, high: 1, counts: [2] }];
  const found = labeled({ classes, numbers }, schema, "p");
  expect(found.classes.rows.map((c) => [c.name, c.count])).toEqual([
    ["Car", 12],
    ["Bus", 0],
  ]);
  expect(found.classes.rows[0]!.to).toBe("/projects/p/tasks?class=car&state=done");
  expect(found.relations.total).toBe(3);
  expect(found.answers.map((a) => [a.id, a.total, a.isWhole])).toEqual([
    ["ok", 5, true],
    ["why", 2, false],
  ]);
  expect(found.answers[0]!.rows[0]!.to).toBe("/projects/p/tasks?answer=ok%3Atrue&state=done");
  expect(found.numbers.map((n) => n.question.id)).toEqual(["humor"]);
  expect(found.others.map((o) => [o.title, o.count])).toEqual([["Note", 5]]);
  expect(found.open).toEqual(["Tone"]);
});

test("the tail is said in one sentence", () => {
  const of = (id: string, ...counts: number[]) => ({
    id,
    total: counts.reduce((a, b) => a + b, 0),
    rows: counts.map((n, i) => ({
      id: String(i),
      name: "",
      color: null,
      count: n,
      tasks: n,
      to: "",
    })),
  });
  const said = (...counts: number[]) => tailInWords(of("classes", ...counts), "class", "classes");
  expect(said(50, 9, 0)).toBe("2 of 3 classes have fewer than 10 labels, 1 of them none.");
  expect(said(50, 9)).toBe("1 of 2 classes has fewer than 10 labels.");
  expect(said(50, 0, 0)).toBe("2 of 3 classes have no labels.");
  expect(said(50, 10)).toBeNull();
  expect(said(3, 2)).toBeNull();
  expect(said(3, 0)).toBe("1 of 2 classes has no labels.");
  const relations = tailInWords(of("relations", 50, 9, 0), "relation", "relations");
  expect(relations).toBe("2 of 3 relations were used fewer than 10 times, 1 of them never.");
});
