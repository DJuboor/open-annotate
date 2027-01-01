/**
 * Changes to the rows, columns and cells of a table. Every place of the grid always belongs to
 * exactly one cell. Lines are distances from the top or the left of the box, before it is turned.
 */
import { centerOf, clamp, type Point, rotate, round } from "../canvas/geometry";
import type { Payloads } from "../types";

export type Table = Payloads["table"];
export type Cell = Table["cells"][number];
type Box = Payloads["bbox"];
/** What lines separate: rows, with lines from left to right, or columns, with lines going down. */
export type Side = "row" | "column";
/** Places of the grid, from the first row and column to the last ones. */
export interface Range {
  readonly row: number;
  readonly column: number;
  readonly toRow: number;
  readonly toColumn: number;
}
/** What the page says in each cell of a table, in the order of its cells. */
export type Said = (table: Table) => string[];

const CLOSEST = 1; // pixels between two lines
const MOST_PLACES = 5000; // the same as on the server

export const linesOf = (t: Table, side: Side): number[] =>
  (side === "row" ? t.row_lines : t.column_lines) ?? [];
export const countOf = (t: Table, side: Side): number => linesOf(t, side).length + 1;
/** Where rows or columns begin and end: their lines, and the edges of the box. */
export const edgesOf = (t: Table, side: Side): number[] => [
  ...[0, ...linesOf(t, side)],
  side === "row" ? t.h : t.w,
];
export const rangeOf = (c: Cell): Range => ({
  row: c.row,
  column: c.column,
  toRow: c.row + (c.row_span ?? 1) - 1,
  toColumn: c.column + (c.column_span ?? 1) - 1,
});
export const meet = (a: Range, b: Range): boolean =>
  a.row <= b.toRow && b.row <= a.toRow && a.column <= b.toColumn && b.column <= a.toColumn;
const both = (a: Range, b: Range): Range => ({
  row: Math.min(a.row, b.row),
  column: Math.min(a.column, b.column),
  toRow: Math.max(a.toRow, b.toRow),
  toColumn: Math.max(a.toColumn, b.toColumn),
});

/** Nobody has divided it yet, or said anything of what is in it. */
export const isBlank = (t: Table): boolean => t.cells.length === 1 && !t.cells[0]!.text;

/** The cell that a place of the grid belongs to. */
export const cellAt = (t: Table, row: number, column: number): Cell | undefined =>
  t.cells.find((c) => meet(rangeOf(c), { row, column, toRow: row, toColumn: column }));

/** For each place of the grid, by row and column, the cell that it belongs to. */
export function placesOf(t: Table): Cell[][] {
  const places: Cell[][] = Array.from({ length: countOf(t, "row") }, () => []);
  for (const cell of t.cells) {
    const { row, column, toRow, toColumn } = rangeOf(cell);
    for (let r = row; r <= toRow; r++)
      for (let c = column; c <= toColumn; c++) places[r]![c] = cell;
  }
  return places;
}

/** A point of the page, as distances from the left and the top of the table. */
export function inTable(t: Box, point: Point): Point {
  const [x, y] = rotate(point, centerOf(t), -(t.r ?? 0));
  return [x - t.x, y - t.y];
}
/** The other way around. */
export const onPage = (t: Box, [x, y]: Point): Point =>
  rotate([t.x + x, t.y + y], centerOf(t), t.r ?? 0);

/** Which row and column a point of the page is in, or null beside the table. */
export function placeAt(t: Table, point: Point): { row: number; column: number } | null {
  const [x, y] = inTable(t, point);
  if (x < 0 || y < 0 || x > t.w || y > t.h) return null;
  const row = linesOf(t, "row").filter((line) => line <= y).length;
  const column = linesOf(t, "column").filter((line) => line <= x).length;
  return { row, column };
}

/** The part of a table that some places take, as a box that is turned like the table. */
export function boxOf(t: Table, { row, column, toRow, toColumn }: Range): Box {
  const [rows, columns] = [edgesOf(t, "row"), edgesOf(t, "column")];
  const [x0, x1] = [columns[column]!, columns[toColumn + 1]!];
  const [y0, y1] = [rows[row]!, rows[toRow + 1]!];
  const [cx, cy] = onPage(t, [(x0 + x1) / 2, (y0 + y1) / 2]);
  const [w, h] = [x1 - x0, y1 - y0];
  return { x: cx - w / 2, y: cy - h / 2, w, h, r: t.r ?? 0 };
}

/** These places and all of the cells that reach into them, so that no cell is cut. */
export function wholeCells(t: Table, range: Range): Range {
  const grown = t.cells
    .map(rangeOf)
    .filter((r) => meet(r, range))
    .reduce(both, range);
  const isSame = Object.entries(grown).every(([key, n]) => range[key as keyof Range] === n);
  return isSame ? range : wholeCells(t, grown);
}

const sorted = (cells: Cell[]): Cell[] =>
  cells.toSorted((a, b) => a.row - b.row || a.column - b.column);

/** The same cell at other places. */
const placed = (c: Cell, { row, column, toRow, toColumn }: Range): Cell => ({
  ...{ ...c, row, column },
  row_span: toRow - row + 1,
  column_span: toColumn - column + 1,
});

/** One cell instead of several. */
function joined(cells: Cell[], range: Range): Cell {
  const text = cells.flatMap((c) => c.text || []).join(" ");
  return placed({ ...cells[0]!, text: text || null }, range);
}

/** Rows as columns and columns as rows, so that what follows is written once, for rows. */
function swapped(t: Table): Table {
  const cells = t.cells.map((c) => ({
    ...c,
    row: c.column,
    column: c.row,
    row_span: c.column_span ?? 1,
    column_span: c.row_span ?? 1,
  }));
  const lines = { row_lines: linesOf(t, "column"), column_lines: linesOf(t, "row") };
  return { ...t, w: t.h, h: t.w, ...lines, cells: sorted(cells) };
}
const along = (t: Table, side: Side, change: (t: Table) => Table): Table =>
  side === "row" ? change(t) : swapped(change(swapped(t)));

/** A box as a table with one cell. */
export const tableFrom = (box: Box, rows: number[] = [], columns: number[] = []): Table => ({
  ...{ ...box, row_lines: rows, column_lines: columns },
  cells: Array.from({ length: (rows.length + 1) * (columns.length + 1) }, (_, i) => ({
    row: Math.floor(i / (columns.length + 1)),
    column: i % (columns.length + 1),
    row_span: 1,
    column_span: 1,
    header: null,
    text: null,
  })),
});

/** One more line. Cells that go over several rows go on over it, the others are cut in two. */
export const withLine = (table: Table, side: Side, at: number): Table =>
  along(table, side, (t) => {
    const edges = edgesOf(t, "row");
    const row = edges.findIndex((edge, i) => at > edge && at < (edges[i + 1] ?? 0));
    const places = edges.length * countOf(t, "column");
    if (row < 0 || places > MOST_PLACES) return t;
    if (at - edges[row]! < CLOSEST || edges[row + 1]! - at < CLOSEST) return t;
    const cells = t.cells.flatMap((c) => {
      const r = rangeOf(c);
      if (r.toRow < row) return c;
      if (r.row > row) return { ...c, row: c.row + 1 };
      if (r.toRow > r.row) return placed(c, { ...r, toRow: r.toRow + 1 });
      return [c, { ...c, row: row + 1, text: null }];
    });
    const row_lines = [...edges.slice(1, row + 1), round(at), ...edges.slice(row + 1, -1)];
    return { ...t, row_lines, cells: sorted(cells) };
  });

/** One line less. What it separated becomes one cell. */
export const withoutLine = (table: Table, side: Side, index: number): Table =>
  along(table, side, (t) => {
    let rest = t.cells.map((cell) => ({ range: rangeOf(cell), cells: [cell] }));
    // Cells on both sides of the line become one, with all others that this one would overlap.
    for (let column = 0; column < countOf(t, "column"); column++) {
      let range = { row: index, column, toRow: index + 1, toColumn: column };
      let hit = rest.filter((r) => meet(r.range, range));
      for (let before = 0; before !== hit.length; ) {
        before = hit.length;
        range = hit.map((r) => r.range).reduce(both, range);
        hit = rest.filter((r) => meet(r.range, range));
      }
      rest = rest.filter((r) => !hit.includes(r));
      rest.push({ range, cells: sorted(hit.flatMap((r) => r.cells)) });
    }
    const up = (row: number) => (row > index ? row - 1 : row);
    const cells = rest.map(({ range, cells }) =>
      joined(cells, { ...range, row: up(range.row), toRow: up(range.toRow) }),
    );
    return {
      ...t,
      row_lines: linesOf(t, "row").filter((_, i) => i !== index),
      cells: sorted(cells),
    };
  });

/** A line at another place, which stays between the lines before and after it. */
export function withLineAt(t: Table, side: Side, index: number, at: number): Table {
  const edges = edgesOf(t, side);
  const [before, after] = [edges[index]!, edges[index + 2]!];
  const space = Math.min(CLOSEST, (after - before) / 2);
  const lines = linesOf(t, side).with(index, round(clamp(at, before + space, after - space)));
  return side === "row" ? { ...t, row_lines: lines } : { ...t, column_lines: lines };
}

/** One cell for all of these places. */
export function merged(t: Table, places: Range): Table {
  const range = wholeCells(t, places);
  const inside = t.cells.filter((c) => meet(rangeOf(c), range));
  const others = t.cells.filter((c) => !inside.includes(c));
  return { ...t, cells: sorted([...others, joined(sorted(inside), range)]) };
}

/** One cell for each of these places. What a cell said stays in the first of its places. */
export function separated(t: Table, places: Range): Table {
  const cells = t.cells.flatMap((c) => {
    const { row, column, toRow, toColumn } = rangeOf(c);
    if (!meet(rangeOf(c), places)) return c;
    const all: Cell[] = [];
    for (let r = row; r <= toRow; r++)
      for (let k = column; k <= toColumn; k++)
        all.push({
          ...placed(c, { row: r, column: k, toRow: r, toColumn: k }),
          text: all.length ? null : c.text,
        });
    return all;
  });
  return { ...t, cells: sorted(cells) };
}

/**
 * Makes whole rows headers of the columns, or whole columns headers of the rows, and back when
 * they are. A cell as wide as the table is the title of the rows below it, so it stands alone.
 */
export function headed(t: Table, side: Side, range: Range): Table {
  const isTitle = range.column === 0 && range.toColumn === countOf(t, "column") - 1;
  const all: Range =
    side === "row"
      ? { ...range, column: 0, toColumn: Infinity }
      : isTitle
        ? range
        : { ...range, row: 0, toRow: Infinity };
  const header = side === "row" ? "column" : "row";
  // The corner stays with the headers of the columns.
  const isMeant = (c: Cell) =>
    meet(rangeOf(c), all) && (side === "row" || isTitle || c.header !== "column");
  const isOn = t.cells.every((c) => !isMeant(c) || c.header === header);
  return {
    ...t,
    cells: t.cells.map((c) => (isMeant(c) ? { ...c, header: isOn ? null : header } : c)),
  };
}

/** A table in another box. Its lines stay where they are on the page, as far as they are in it. */
export function fitted(t: Table, box: Box): Table {
  const [x, y] = inTable(box, onPage(t, [0, 0]));
  const cut = (table: Table, side: Side, by: number, end: number) =>
    along(table, side, (now) => {
      const lines = linesOf(now, "row").map((line) => round(line + by));
      const first = lines.filter((line) => line < CLOSEST).length;
      const kept = lines.filter((line) => line >= CLOSEST && line <= end - CLOSEST);
      const last = first + kept.length;
      const cells = now.cells.flatMap((c) => {
        const r = rangeOf(c);
        if (r.toRow < first || r.row > last) return [];
        const row = Math.max(r.row, first) - first;
        return placed(c, { ...r, row, toRow: Math.min(r.toRow, last) - first });
      });
      return { ...now, row_lines: kept, cells };
    });
  return { ...cut(cut(t, "row", y, box.h), "column", x, box.w), ...box };
}

/**
 * Lets the texts follow the page after a change. A cell says what the page says at its place,
 * unless somebody typed something else into it, or into one of those it was made from.
 */
export function refilled(before: Table, after: Table, said: Said): Table {
  const [was, now] = [said(before), said(after)];
  // Models and browsers put spaces between the words of a page in different places.
  const isSame = (a: string, b: string) => a.replace(/\s+/g, "") === b.replace(/\s+/g, "");
  const isTyped = before.cells.map((c, i) => !!c.text && !isSame(c.text, was[i]!));
  const isBlank = before.cells.every((c) => !c.text);
  const isGrid = (["row", "column"] as const).every(
    (s) => countOf(before, s) === countOf(after, s),
  );
  const keyOf = (c: Cell) => Object.values(rangeOf(c)).join();
  const places = new Map(before.cells.map((c, i) => [keyOf(c), i]));
  const cells = after.cells.map((c, i) => {
    const same = isGrid ? places.get(keyOf(c)) : undefined;
    const from = same === undefined ? madeFrom(before, after, c) : [same];
    if (from.some((n) => isTyped[n])) return c;
    if (same !== undefined) {
      const isJustTyped = (c.text || null) !== (before.cells[same]!.text || null);
      if (isJustTyped || (was[same] === now[i] && !isBlank)) return c;
    }
    return { ...c, text: now[i] || null };
  });
  return { ...after, cells };
}

/** Which cells of a table lay where this cell lies now. */
function madeFrom(before: Table, after: Table, cell: Cell): number[] {
  const middle = ({ x, y, w, h }: Box): Point => [x + w / 2, y + h / 2];
  const holds = (b: Box, point: Point) => {
    const [x, y] = inTable(b, point);
    return x >= 0 && y >= 0 && x <= b.w && y <= b.h;
  };
  const box = boxOf(after, rangeOf(cell));
  return before.cells.flatMap((c, i) => {
    const old = boxOf(before, rangeOf(c));
    return holds(old, middle(box)) || holds(box, middle(old)) ? i : [];
  });
}
