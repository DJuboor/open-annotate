import { expect, it } from "vitest";
import { excerpt, pieces } from "./excerpt";

const text = `${"Nothing happened here. ".repeat(40)}Ada met Zoë.${" And nothing came after it.".repeat(40)}`;
const ada = { start: text.indexOf("Ada"), end: text.indexOf("Ada") + 3 };
const zoe = { start: text.indexOf("Zoë"), end: text.indexOf("Zoë") + 3 };

it("shows a long text around what is marked, cut between words", () => {
  const { parts, left } = excerpt(text, [zoe, ada]);
  expect(left).toBe(0);
  expect(parts).toHaveLength(1);
  const shown = text.slice(parts[0]!.start, parts[0]!.end);
  expect(shown).toContain("Ada met Zoë.");
  expect(shown.length).toBeLessThan(200);
  expect(text[parts[0]!.start]).toBe(" ");
  expect(excerpt("Ada met Zoë.", [ada]).parts).toEqual([{ start: 0, end: 12 }]);
  expect(excerpt(text, []).parts).toEqual([{ start: 0, end: expect.any(Number) }]);
});

it("says how many more there are than it shows", () => {
  const every = (step: number) =>
    Array.from({ length: 9 }, (_, n) => ({ start: n * step, end: n * step + 7 }));
  const apart = excerpt(text, every(200));
  expect([apart.parts.length, apart.left]).toEqual([5, 4]);
  const close = excerpt(text, every(160));
  expect([close.parts.length, close.left]).toEqual([1, 4]);
});

it("cuts a text where marks begin and end, also inside of each other", () => {
  const outer = { start: 2, end: 9 };
  const inner = { start: 4, end: 6 };
  expect(pieces({ start: 0, end: 12 }, [inner, outer])).toEqual([
    { start: 0, end: 2, marks: [] },
    { start: 2, end: 4, marks: [outer] },
    { start: 4, end: 6, marks: [outer, inner] },
    { start: 6, end: 9, marks: [outer] },
    { start: 9, end: 12, marks: [] },
  ]);
});
