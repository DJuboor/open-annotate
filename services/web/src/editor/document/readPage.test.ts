import { expect, test } from "vitest";
import type { Label } from "../types";
import { around, fresh, goesOn } from "./readPage";

const box = (id: string, page: number, y: number): Label =>
  ({
    id,
    class_id: "text",
    kind: "bbox",
    data: { page, x: 10, y, w: 200, h: 40 },
    attributes: {},
    source: "human",
    confidence: null,
    edited: false,
  }) as Label;
const next = (source: string, target: string): Label =>
  ({
    ...box(`${source}-${target}`, 0, 0),
    class_id: "next",
    kind: "relation",
    data: { source, target },
  }) as Label;
const all = (...labels: Label[]) => new Map(labels.map((l) => [l.id, l]));

test("what somebody labeled already stays, and keeps its place among what a model found", () => {
  const found = [box("m1", 0, 10), box("m2", 0, 100), next("m1", "m2")];
  const { added, order, links } = fresh(found, all(box("mine", 0, 101)));
  expect(added.map((l) => [l.id, l.source])).toEqual([["m1", "model"]]);
  expect(order).toEqual(["m1", "mine"]);
  expect(links.map((l) => l.data)).toEqual([{ source: "m1", target: "mine" }]);
});

test("a page comes after the last block before it, and before the first after it", () => {
  const labels = [box("a", 0, 10), box("b", 0, 100), box("c", 3, 10), box("d", 3, 100)];
  const links = [next("a", "b"), next("b", "c"), next("c", "d")];
  expect(around(all(...labels, ...links), "next", 1)).toEqual({ before: "b", after: "c" });
  expect(around(all(...labels), "next", 1)).toEqual({ before: undefined, after: undefined });
});

test("a paragraph goes on when it ends within a sentence and the rest begins small", () => {
  expect(goesOn("the unhealthy effects", "of cast-iron stoves")).toBe(true);
  expect(goesOn("in spring.”", "of cast-iron stoves")).toBe(false);
  expect(goesOn("the city of", "Messina was")).toBe(false);
});
