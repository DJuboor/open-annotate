import { expect, test } from "vitest";
import type { Schemas } from "@/api/client";
import { said } from "./said";

const schema = {
  classes: [
    { id: "car", name: "Car", color: "#aa0000" },
    { id: "boat", name: "Boat", color: "#0000aa" },
  ],
  questions: [
    { id: "light", title: "Light", type: "select", options: [{ id: "day", name: "By day" }] },
    { id: "better", title: "Better answer", type: "preference" },
    { id: "true", title: "Is it true", type: "boolean", scope: "response" },
    { id: "met", title: "Met", type: "boolean", scope: "criterion" },
  ],
} as unknown as Schemas["LabelSchema"];

const label = (kind: string, class_id: string, data: object = {}) =>
  ({ id: `${class_id}${Math.random()}`, kind, class_id, data }) as Schemas["AnnotationOut"];

test("labels are said with the names of the schema", () => {
  const { things, answers } = said(
    [
      label("bbox", "boat"),
      label("bbox", "car"),
      label("polygon", "car"),
      label("answer", "light", { value: "day" }),
      label("answer", "better", { value: -3 }),
      label("answer", "true", { value: false, target: "responses/b" }),
      label("answer", "met", { value: true, target: "responses/b/criteria/c1" }),
      label("answer", "met", { value: false, target: "responses/b/criteria/c2" }),
    ],
    schema,
  );
  expect(things.map((t) => [t.name, t.count])).toEqual([
    ["Car", 2],
    ["Boat", 1],
  ]);
  expect(answers.map((a) => [a.question, a.answer])).toEqual([
    ["Light", "By day"],
    ["Better answer", "The first is much better"],
    ["Is it true (response B)", "No"],
    ["Met (response B)", "Yes to 1 of 2"],
  ]);
});
