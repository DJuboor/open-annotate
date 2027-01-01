import { describe, expect, it } from "vitest";
import {
  boxOf,
  cellAt,
  fitted,
  headed,
  merged,
  placesOf,
  rangeOf,
  refilled,
  separated,
  type Table,
  tableFrom,
  withLine,
  withLineAt,
  withoutLine,
} from "./grid";

const BOX = { x: 100, y: 100, w: 90, h: 40 };
const THERE = (row: number, column: number, toRow: number, toColumn: number) => ({
  ...{ row, column, toRow, toColumn },
});
/** Two rows and three columns that say a to f. */
const table = (): Table => {
  const empty = tableFrom(BOX, [20], [30, 60]);
  return { ...empty, cells: empty.cells.map((c, i) => ({ ...c, text: "abcdef"[i]! })) };
};
/** The texts of a table by place. Where a cell goes on, it is there again. */
const said = (t: Table) => placesOf(t).map((row) => row.map((c) => c?.text ?? "").join(" "));

describe("lines", () => {
  it("cut the cells they go through, and go over those that cover several rows", () => {
    const wide = merged(table(), THERE(0, 0, 1, 0));
    const more = withLine(wide, "row", 10);
    expect(more.row_lines).toEqual([10, 20]);
    expect(rangeOf(cellAt(more, 0, 0)!)).toEqual(THERE(0, 0, 2, 0));
    expect(said(more)).toEqual(["a d b c", "a d  ", "a d e f"]);
  });

  it("make one cell of what they separated when they go", () => {
    expect(said(withoutLine(table(), "column", 1))).toEqual(["a b c", "d e f"]);
    expect(withoutLine(table(), "column", 1).column_lines).toEqual([30]);
  });

  it("stay between their neighbors when somebody drags them too far", () => {
    expect(withLineAt(table(), "column", 0, 500).column_lines).toEqual([59, 60]);
    expect(withLine(table(), "column", 30.4)).toMatchObject({ column_lines: [30, 60] });
  });
});

describe("cells", () => {
  it("become one with all that reach into what was chosen, and separate again", () => {
    const first = merged(table(), THERE(0, 1, 1, 1));
    const all = merged(first, THERE(0, 0, 0, 1));
    expect(all.cells.map(rangeOf)).toEqual([
      THERE(0, 0, 1, 1),
      THERE(0, 2, 0, 2),
      THERE(1, 2, 1, 2),
    ]);
    const again = separated(all, THERE(1, 1, 1, 1));
    expect(said(again)).toEqual(["a b e d  c", "  f"]);
  });

  it("are headers by whole rows and columns, and the corner stays with the columns", () => {
    const both = headed(headed(table(), "row", THERE(0, 1, 0, 1)), "column", THERE(1, 0, 1, 0));
    const kinds = both.cells.map((c) => c.header);
    expect(kinds).toEqual(["column", "column", "column", "row", null, null]);
    expect(headed(both, "row", THERE(0, 0, 0, 0)).cells.map((c) => c.header)).toEqual([
      ...[null, null, null, "row", null, null],
    ]);
  });

  it("lie in the table as it is turned", () => {
    const turned = { ...table(), r: 90 };
    // The first row of a table turned to the right is at its right side.
    const { x, y, w, h, r } = boxOf(turned, THERE(0, 0, 0, 0));
    expect([x + w / 2, y + h / 2, r]).toEqual([155, 90, 90]);
  });
});

describe("a box that changes", () => {
  it("leaves the lines on the page, and drops those that are not in it any more", () => {
    const smaller = fitted(table(), { x: 140, y: 100, w: 50, h: 40 });
    expect(smaller.column_lines).toEqual([20]);
    expect(said(smaller)).toEqual(["b c", "e f"]);
  });
});

describe("texts", () => {
  /** A page that says left and right, 20 and 50 points from the left edge of the table. */
  const page = (t: Table) =>
    t.cells.map((c) => {
      const { x, y, w, h } = boxOf(t, rangeOf(c));
      const isIn = (at: number) => at > x && at < x + w && y < 110 && y + h > 110;
      return [isIn(120) && "left", isIn(150) && "right"].filter(Boolean).join(" ");
    });

  it("follow the page when a line moves, unless somebody typed them", () => {
    const empty = tableFrom(BOX, [], [30]);
    const before = refilled(empty, empty, page);
    expect(said(before)).toEqual(["left right"]);
    expect(said(refilled(before, withLineAt(before, "column", 0, 60), page))).toEqual([
      "left right ",
    ]);
    const typed = {
      ...before,
      cells: before.cells.with(1, { ...before.cells[1]!, text: "RIGHT" }),
    };
    const kept = refilled(before, typed, page);
    expect(said(refilled(kept, withLineAt(kept, "column", 0, 40), page))).toEqual(["left RIGHT"]);
  });

  it("follow the page where a model put other spaces between the words", () => {
    const empty = tableFrom(BOX, [], [30]);
    const before = refilled(empty, empty, page);
    const read = {
      ...before,
      cells: before.cells.with(1, { ...before.cells[1]!, text: "ri ght" }),
    };
    expect(said(refilled(read, withLineAt(read, "column", 0, 60), page))).toEqual(["left right "]);
  });

  it("come from the page for cells that a new line makes", () => {
    const one = tableFrom(BOX);
    const before = refilled(one, one, page);
    expect(said(refilled(before, withLine(before, "column", 30), page))).toEqual(["left right"]);
    expect(said(before)).toEqual(["left right"]);
  });
});
