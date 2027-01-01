import { expect, it } from "vitest";
import { type Cell, rangeOf, type Table } from "./grid";
import { isProposal, type Placed, proposed, tightened } from "./propose";

/** Words on a page, 5 points wide for each letter and 8 high, by where their lines begin. */
const words = (...lines: [y: number, ...[x: number, text: string][]][]): Placed[] =>
  lines.flatMap(([y, ...parts]) =>
    parts.flatMap(([x, text]) => {
      let at = x;
      return text.split(" ").map((word) => {
        const box = { x0: at, y0: y, x1: at + word.length * 5, y1: y + 8 };
        at = box.x1 + 3;
        return { text: word, box };
      });
    }),
  );
const rule = (x0: number, x1: number, y: number) => ({ x0, x1, y0: y, y1: y });
const sizeOf = (t: Table) => [t.row_lines!.length + 1, t.column_lines!.length + 1];
const spans = (t: Table) =>
  t.cells
    .filter((c) => (c.row_span ?? 1) > 1 || (c.column_span ?? 1) > 1)
    .map((c: Cell) => Object.values(rangeOf(c)));

const SCORES = words(
  [100, [150, "Before treatment"], [300, "After treatment"]],
  [114, [20, "Group"], [150, "Mean"], [210, "SD"], [300, "Mean"], [360, "SD"]],
  [130, [20, "Control"], [150, "12.1"], [210, "3.2"], [300, "12.4"], [360, "3.0"]],
  [144, [20, "Training"], [150, "11.8"], [210, "2.9"], [300, "17.3"], [360, "3.8"]],
);
const RULES = [rule(18, 380, 97), rule(148, 230, 111), rule(298, 380, 111), rule(18, 380, 126)];
const BOX = { x: 16, y: 96, w: 368, h: 60 };

/** Given a table with lines only below its headers, titles over two columns are one cell. */
it("finds the columns, the rows, and headers that go over several columns", () => {
  const table = proposed(BOX, SCORES, RULES);
  expect(sizeOf(table)).toEqual([4, 5]);
  expect(spans(table)).toEqual(
    expect.arrayContaining([
      [0, 1, 0, 2],
      [0, 3, 0, 4],
    ]),
  );
  expect(table.cells.filter((c) => c.header === "column").every((c) => c.row < 2)).toBe(true);
});

/** Given a table printed on its side, rows are still rows. */
it("turns a table to where its words read", () => {
  const up = SCORES.map(({ text, box }) => ({
    ...{ text, turn: 3 },
    box: { x0: box.y0, x1: box.y1, y0: 400 - box.x1, y1: 400 - box.x0 },
  }));
  const lines = RULES.map(({ x0, x1, y0 }) => ({ x0: y0, x1: y0, y0: 400 - x1, y1: 400 - x0 }));
  const table = proposed({ x: 96, y: 16, w: 60, h: 368 }, up, lines);
  expect([table.r, table.w, table.h]).toEqual([270, 368, 60]);
  expect(sizeOf(table)).toEqual([4, 5]);
});

it("has one cell where the page says nothing", () => {
  expect(sizeOf(proposed(BOX, [], []))).toEqual([1, 1]);
});

/** Given a box drawn far around a table, the same table comes out as with a close one. */
it("does not depend on how close somebody drew the box", () => {
  const loose = { x: 2, y: 80, w: 410, h: 90 };
  const close = { x: 17, y: 97, w: 365, h: 56 };
  const [a, b] = [loose, close].map((box) => tightened(box, SCORES, RULES));
  expect(a).toEqual(b);
});

it("knows a table that nobody changed", () => {
  const nothing = (t: Table) => t.cells.map(() => "");
  const table = proposed(BOX, SCORES, RULES);
  expect(isProposal(table, SCORES, RULES, nothing)).toBe(true);
  const moved = { ...table, column_lines: table.column_lines!.with(0, 60) };
  expect(isProposal(moved, SCORES, RULES, nothing)).toBe(false);
});
