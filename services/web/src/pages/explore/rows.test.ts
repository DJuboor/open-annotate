import { expect, test } from "vitest";
import { HEAD, Rows } from "./rows";

// Ten rivers and seven beaches.
const SLICES = [
  { code: 0, from: 0, to: 10 },
  { code: 1, from: 10, to: 17 },
];

test("a head stands above the rows of each slice", () => {
  const rows = new Rows(SLICES, 4, 100, true);
  expect(rows.count).toBe(1 + 3 + 1 + 2);
  expect(rows.total).toBe(2 * HEAD + 5 * 100);
  expect(rows.at(3)).toEqual({ isHead: false, from: 8, to: 10 });
  expect(rows.at(4)).toEqual({ isHead: true, slice: SLICES[1] });
  expect(new Rows(SLICES.slice(0, 1), 4, 100, false).at(0)).toMatchObject({ from: 0, to: 4 });
});

test("every picture is found in its row, whatever fits beside it", () => {
  for (const columns of [2, 3, 4, 12]) {
    const rows = new Rows(SLICES, columns, 100, true);
    for (let i = 0; i < 17; i++) {
      const row = rows.at(rows.rowOf(i));
      expect(!row.isHead && row.from <= i && i < row.to).toBe(true);
      // What stands at the height of a picture is the first one of its row.
      expect(rows.firstBelow(rows.topOf(i))).toBe(!row.isHead && row.from);
    }
  }
});

test("up and down go to the row beside, also into another slice", () => {
  const rows = new Rows(SLICES, 4, 100, true); // 0–3, 4–7, 8–9 | 10–13, 14–16
  expect(rows.beside(1, 1)).toBe(5);
  expect(rows.beside(7, 1)).toBe(9);
  expect(rows.beside(9, 1)).toBe(11);
  expect(rows.beside(12, -1)).toBe(9);
  expect(rows.beside(2, -1)).toBe(2);
  expect(rows.beside(15, 1)).toBe(15);
});

test("the first picture that is whole is never out of the wall", () => {
  const rows = new Rows(SLICES, 4, 100, true);
  expect(rows.firstBelow(-300)).toBe(0);
  expect(rows.firstBelow(HEAD + 101)).toBe(8);
  expect(rows.firstBelow(HEAD + 201)).toBe(10); // the rest of the rivers is above, the beaches come
  expect(rows.firstBelow(5000)).toBe(16);
});
