import { expect, test } from "vitest";
import type { Attribute, Label } from "../types";
import { writtenAbout } from "./whose";

type Sets = Parameters<typeof writtenAbout>[2];
const total = (x: number, attributes: object, page = 0) =>
  ({
    class_id: "total",
    kind: "bbox",
    data: { x, y: 0, w: 50, h: 10, page },
    attributes,
  }) as unknown as Label;
const by = (name: string, ...annotations: Label[]) => ({ user: { name }, annotations });
const text = { id: "text", name: "Text", type: "text" } as Attribute;
const paid = { id: "paid", name: "Paid", type: "boolean" } as Attribute;

test("says who wrote what about the same place, and nothing where all wrote the same", () => {
  const mine = total(0, { text: "4.468,81 €" });
  const sets = [
    by("Dana Ortiz", mine, total(200, { text: "1" })),
    by("Lee Wong", total(2, { text: "4,468.81" }), total(200, { text: "1 " })),
    by("Kim Park", total(1, { text: "4.468,81 €" }), total(0, { text: "9" }, 1)),
  ] as unknown as Sets;
  expect(writtenAbout(mine, [text], sets)).toEqual([
    { attribute: null, who: "Dana, Kim", value: "4.468,81 €" },
    { attribute: null, who: "Lee", value: "4,468.81" },
  ]);
  expect(writtenAbout(total(200, {}), [text], sets)).toEqual([]);
  expect(writtenAbout(total(400, {}), [text], sets)).toEqual([]);
});

test("a class with several attributes names the one that differs", () => {
  const sets = [
    by("Dana Ortiz", total(0, { paid: true })),
    by("Lee Wong", total(0, { text: "" })),
  ] as unknown as Sets;
  expect(writtenAbout(total(0, {}), [text, paid], sets)).toEqual([
    { attribute: "Paid", who: "Dana", value: "Yes" },
    { attribute: "Paid", who: "Lee", value: "No" },
  ]);
});
