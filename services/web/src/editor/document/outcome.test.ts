import { describe, expect, it } from "vitest";
import type { Label, LabelSchema } from "../types";
import { flow, itemsIn, outcomeOf, runsIn, tableIn, whole, withCell } from "./outcome";
import examples from "./paragraphs.json";

const attributes = [{ id: "text", name: "Text", type: "text" }];
const schema = {
  classes: [
    { id: "text", name: "Text", kinds: ["bbox"], attributes },
    { id: "header", name: "Header", kinds: ["bbox"], attributes },
  ],
  relations: [
    { id: "next", name: "is read before", means: "order" },
    { id: "goes_on", name: "goes on in", means: "same" },
  ],
} as unknown as LabelSchema;
const roles = { text: "text", header: "aside" } as const;
const block = (id: string, text: string, class_id = "text", page = 0) =>
  ({ id, class_id, kind: "bbox", data: { page }, attributes: { text } }) as unknown as Label;
const link = (class_id: string, source: string, target: string) =>
  ({ id: source + target, class_id, kind: "relation", data: { source, target } }) as Label;
const made = (labels: Label[], links: Label[]) =>
  outcomeOf(labels, links, schema, roles, (owner) => owner.attributes?.[0]);

describe("outcome", () => {
  it("joins lines as the files do", () => {
    for (const [lines, said] of examples) expect(flow(lines!)).toBe(said);
  });

  it("takes only what stands around a formula for its marks", () => {
    expect(runsIn("where $x$ costs $5 and $6").filter((r) => r.isFormula)).toEqual([
      { text: "x", isFormula: true },
    ]);
  });

  it("follows the order, puts parts together, and keeps the rest for the end", () => {
    const labels = [
      block("h", "Journal", "header"),
      block("a", "They fly in au-"),
      block("note", "See below"),
      block("b", "tumn.", "text", 1),
      block("c", "The end.", "text", 1),
    ];
    const links = [link("next", "a", "b"), link("next", "b", "c"), link("goes_on", "a", "b")];
    const { ordered, loose, aside } = made(labels, links);
    expect(ordered.map(whole)).toEqual(["They fly in autumn.", "The end."]);
    expect(loose.map(whole)).toEqual(["See below"]);
    expect(aside.map(whole)).toEqual(["Journal"]);
  });

  it("shows each block once when they go in a circle", () => {
    const both = ["next", "goes_on"].flatMap((t) => [link(t, "a", "b"), link(t, "b", "a")]);
    const { ordered } = made([block("a", "a"), block("b", "b")], both);
    expect(ordered.map(whole)).toEqual(["a b"]);
  });

  it("finds the items of a list", () => {
    const [list] = made([block("a", "1. by ear\n2. by\neye\n")], []).loose;
    expect(itemsIn(list!)).toEqual([
      { number: 1, text: "by ear" },
      { number: 2, text: "by eye" },
    ]);
  });

  it("changes one cell of a table and nothing else", () => {
    const rows = tableIn('<table><tr><th colspan="2">Birds</th></tr><tr><td>1</td><td>2</td></tr>');
    expect(withCell(rows!, [1, 1], "< 3")).toBe(
      '<table><tr><th colspan="2">Birds</th></tr><tr><td>1</td><td>&lt; 3</td></tr></table>',
    );
  });
});
