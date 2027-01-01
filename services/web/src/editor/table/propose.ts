/**
 * The rows, columns and cells that the words and the lines of a page suggest for a table.
 *
 * Columns are where the pieces of ruled lines meet, and where no word stands in any row. Rows are
 * lines of text, and a line belongs to the one above when it only goes on with it. The numbers were
 * chosen with 301 tables of PubTables-1M; `em` is the height of a line of text.
 */
import { type Bounds, boxFrom, centerOf, grown, round, union, within } from "../canvas/geometry";
import type { Payloads } from "../types";
import {
  type Cell,
  countOf,
  edgesOf,
  inTable,
  linesOf as linesOfTable,
  meet,
  merged,
  rangeOf,
  type Said,
  type Table,
  tableFrom,
} from "./grid";

/** A word of a page, as far as tables care. */
export interface Placed {
  readonly text: string;
  readonly box: Bounds;
  /** Which way it reads: 0 to the right, 1 down, 2 to the left, 3 up. */
  readonly turn?: number;
}
interface Word extends Bounds {
  readonly text: string;
}
interface Line {
  /** The middle of its words, and how far they reach up and down. */
  y: number;
  y0: number;
  y1: number;
  readonly words: Word[];
}
type Box = Payloads["bbox"];

const SPACE = 2; // points between a table and its box
const WIDE = 0.9; // share of a table that a line from side to side covers
const SAME_LINE = 0.3; // em between the middles of words in one line
const SAME_ROW = 0.75; // em; lines this close are one row, such as a label beside two lines of text
const LEADING = 1.27; // em between the lines of one cell, where rows stand further apart

/** Proposes a table for a box. Its cells are empty: what they say comes from the page. */
export function proposed(
  drawn: Box,
  onPage: readonly Placed[],
  ruledOnPage: readonly Bounds[],
): Table {
  const box = upright(drawn, onPage);
  const flat = ({ x0, y0, x1, y1 }: Bounds): Bounds => {
    const [a, b] = [inTable(box, [x0, y0]), inTable(box, [x1, y1])];
    return {
      ...{ x0: Math.min(a[0], b[0]), x1: Math.max(a[0], b[0]) },
      ...{ y0: Math.min(a[1], b[1]), y1: Math.max(a[1], b[1]) },
    };
  };
  const words = onPage
    .map((w): Word => ({ ...flat(w.box), text: w.text }))
    .filter((w) => middleX(w) > 0 && middleX(w) < box.w && middleY(w) > 0 && middleY(w) < box.h);
  if (!words.length) return tableFrom(box);
  const ruled = ruledOnPage
    .map(flat)
    .filter((r) => r.x1 > 0 && r.x0 < box.w && r.y1 > 0 && r.y0 < box.h);
  return new Proposal(box, words, ruled).table();
}

/**
 * A box drawn by hand, drawn in around the words and lines that are in it. What is proposed does not
 * depend on how close to the table somebody began.
 */
export function tightened(box: Box, words: readonly Placed[], ruled: readonly Bounds[]): Box {
  const room = { x0: box.x, y0: box.y, x1: box.x + box.w, y1: box.y + box.h };
  const isIn = (b: Bounds) =>
    middleX(b) > room.x0 && middleX(b) < room.x1 && middleY(b) > room.y0 && middleY(b) < room.y1;
  const inside = words.map((w) => w.box).filter(isIn);
  if (!inside.length) return box;
  const all = [...inside, ...ruled.filter((r) => within(r, grown(room, 0.02)))].reduce(union);
  const [x0, y0] = [Math.max(all.x0 - SPACE, 0), Math.max(all.y0 - SPACE, 0)];
  return boxFrom([x0, y0], [all.x1 + SPACE, all.y1 + SPACE]);
}

/** Whether a table is as it was proposed, so that nothing is lost when it is proposed again. */
export function isProposal(
  table: Table,
  words: readonly Placed[],
  ruled: readonly Bounds[],
  said: Said,
): boolean {
  const { x, y, w, h, r } = table;
  const other = proposed({ x, y, w, h, r: r ?? 0 }, words, ruled);
  const isNear = (["row", "column"] as const).every((side) => {
    const [a, b] = [linesOfTable(table, side), linesOfTable(other, side)];
    return a.length === b.length && a.every((line, i) => Math.abs(line - b[i]!) < 0.1);
  });
  const formOf = ({ text, ...cell }: Cell) =>
    JSON.stringify({ ...rangeOf(cell), h: cell.header ?? null });
  const texts = said(table);
  return (
    isNear &&
    table.cells.length === other.cells.length &&
    table.cells.every(
      (c, i) => formOf(c) === formOf(other.cells[i]!) && (c.text ?? "") === texts[i],
    )
  );
}

const middleX = (b: Bounds) => (b.x0 + b.x1) / 2;
const middleY = (b: Bounds) => (b.y0 + b.y1) / 2;

/** The box turned to where its words read, as in tables that are printed on their side. */
function upright(box: Box, words: readonly Placed[]): Box {
  const turns = [0, 0, 0, 0];
  for (const { box: b, turn } of words) {
    const [x, y] = inTable(box, [middleX(b), middleY(b)]);
    if (x > 0 && y > 0 && x < box.w && y < box.h) turns[turn ?? 0]! += 1;
  }
  const turn = turns.indexOf(Math.max(...turns));
  if (!turn || box.r) return box;
  const [x, y] = centerOf(box);
  const [w, h] = turn % 2 ? [box.h, box.w] : [box.w, box.h];
  return { x: x - w / 2, y: y - h / 2, w, h, r: turn * 90 };
}

class Proposal {
  private readonly em: number;
  private readonly lines: Line[];
  /** Words of a line that stand no further apart than in a sentence. */
  private readonly chunks: Map<Line, Bounds[]>;
  private readonly across: Bounds[];
  /** How many lines of text the headers have, and how many rows. */
  private readonly headLines: number;
  private headRows = 1;
  private readonly columns: number[];
  /** Where the words of each column begin and end. */
  private readonly extents: [number, number][];

  constructor(
    private readonly box: Box,
    private readonly words: readonly Word[],
    private readonly ruled: readonly Bounds[],
  ) {
    this.em = median(words.map((w) => w.y1 - w.y0));
    this.across = ruled.filter((r) => r.x1 - r.x0 > r.y1 - r.y0);
    this.lines = linesOf(words, this.em);
    this.chunks = new Map(this.lines.map((line) => [line, chunksOf(line, this.em * 0.41)]));
    this.headLines = this.findHeadLines();
    const telling = this.lines.slice(this.headLines).filter((l) => this.chunks.get(l)!.length > 1);
    const lines =
      telling.length > 1 ? telling : this.lines.filter((l) => this.chunks.get(l)!.length > 1);
    this.columns = this.findColumns(lines);
    this.extents = Array.from({ length: this.columns.length + 1 }, () => [Infinity, -Infinity]);
    for (const w of lines.flatMap((line) => line.words)) {
      const extent = this.extents[this.columnOf(w)]!;
      extent[0] = Math.min(extent[0], w.x0);
      extent[1] = Math.max(extent[1], w.x1);
    }
  }

  table(): Table {
    const rows = this.findRows();
    const cuts = rows.slice(1).map((row, i) => {
      const above = rows[i]!;
      const rule = this.rulesBetween(above.at(-1)!, row[0]!)[0];
      const [end, start] = [Math.max(...above.map((l) => l.y1)), Math.min(...row.map((l) => l.y0))];
      return rule ? middleY(rule) : (end + start) / 2;
    });
    let table = tableFrom(this.box, rising(cuts, this.box.h), rising(this.columns, this.box.w));
    if (countOf(table, "row") === rows.length && table.column_lines!.length === this.columns.length)
      table = this.withSpans(table, rows);
    const width = countOf(table, "column");
    return {
      ...table,
      column_lines: table.column_lines!.map((x) => round(this.inGap(x))),
      cells: table.cells.map((c) => {
        const isHead = c.row < this.headRows && rows.length > 1;
        const isTitle = width > 1 && c.column_span === width;
        return { ...c, header: isHead ? "column" : isTitle ? "row" : null };
      }),
    };
  }

  private readonly columnOf = (b: Bounds): number =>
    this.columns.filter((x) => x <= middleX(b)).length;

  private rulesBetween(a: Line, b: Line): Bounds[] {
    const [from, to] = [(a.y0 + a.y1 * 2) / 3, (b.y0 * 2 + b.y1) / 3];
    return this.across.filter((r) => middleY(r) > from && middleY(r) < to);
  }

  /** Whether lines go from side to side, and not only over the titles of some columns. */
  private isWide(rules: readonly Bounds[]): boolean {
    const start = Math.min(...this.words.map((w) => w.x0)) + 2 * this.em;
    return coverOf(rules, this.box.w) > WIDE && rules.some((r) => r.x0 < start);
  }

  /** The headers end at the first line from side to side, or after the first line of text. */
  private findHeadLines(): number {
    const { lines, chunks, em } = this;
    const wide = lines.flatMap((a, i) =>
      lines[i + 1] && this.isWide(this.rulesBetween(a, lines[i + 1]!)) ? i + 1 : [],
    );
    let [end = 1] = wide;
    const second = wide[1] ?? Infinity;
    // Titles of several columns have such a line below them, and then come those of each column.
    if (second - end <= 3 && wide.length < lines.length * 0.3) {
      const next = lines.slice(end, second);
      const isMore = next.flatMap((l) => chunks.get(l)!).length > chunks.get(lines[0]!)!.length;
      const isName = (w: Word) => !isNumber([w]) || /^\(?(\d{1,2}|(19|20)\d\d)\)?$/.test(w.text);
      if (isMore && next.every((l) => l.words.every(isName))) end = second;
    }
    if (lines[end - 1]!.y > (this.box.h * 2) / 3) end = 1;
    while (end < lines.length - 1 && lines[end]!.y - lines[end - 1]!.y < em * SAME_ROW) end += 1;
    return end;
  }

  private findColumns(lines: readonly Line[]): number[] {
    const { em } = this;
    const cuts = (x: number) => (line: Line) =>
      line.words.some((w) => w.x0 < x - 0.5 && w.x1 > x + 0.5);
    const ruled = meetings(this.ruled, this.box, em).filter(
      (x) => lines.filter(cuts(x)).length <= lines.length * 0.1,
    );
    // The fewer lines there are, the more often words stand below each other by chance.
    const least = lines.length > 7 ? 0.45 : lines.length > 3 ? 0.6 : 0.9;
    const sure = gapsOf(lines, em, least * em, Math.floor(lines.length * 0.06));
    // One line in a few may run over a wide gap.
    const few = Math.max(1, Math.floor(lines.length * 0.12));
    const likely = lines.length > 4 ? gapsOf(lines, em, 1.2 * em, few) : [];
    const gaps = [...sure, ...likely.filter(([a, b]) => !sure.some(([c, d]) => a < d && c < b))]
      .filter(([a, b]) => !ruled.length || b - a > em)
      .filter(([a, b]) => !ruled.some((x) => x > a - em && x < b + em));
    return [...ruled, ...gaps.map((gap) => clearest(gap, this.lines))].sort((a, b) => a - b);
  }

  /**
   * Pieces of lines often meet where the words of a column begin. In the middle of the gap a line is
   * easier to see, and every word stays on its side.
   */
  private readonly inGap = (x: number): number => {
    const isDrawn = this.ruled.some((r) => r.y1 - r.y0 > this.em && Math.abs(r.x0 - x) < 2);
    if (isDrawn) return x;
    const left = this.words
      .filter((w) => middleX(w) < x)
      .map((w) => (w.x1 <= x ? w.x1 : middleX(w)));
    const right = this.words
      .filter((w) => middleX(w) >= x)
      .map((w) => (w.x0 >= x ? w.x0 : middleX(w)));
    return left.length && right.length ? (Math.max(...left) + Math.min(...right)) / 2 : x;
  };

  private findRows(): Line[][] {
    const { lines, headLines, em } = this;
    const steps = lines.slice(1).map((line, i) => line.y - lines[i]!.y);
    const body = lines
      .map((line, i) => ({
        isFirst: line.words.some((w) => !this.columnOf(w)),
        step: steps[i - 1]!,
      }))
      .slice(headLines + 1)
      .filter(({ step }) => step > em * SAME_ROW);
    // Where lines that go on are set closer than the others, the distance alone tells.
    const first = body.flatMap((l) => (l.isFirst ? l.step : [])).sort((a, b) => a - b);
    const others = body.flatMap((l) => (l.isFirst ? [] : l.step));
    const [most, least] = [Math.max(...others), first[Math.floor(first.length / 10)] ?? 0];
    const isSpaced = others.length > 0 && first.length > 1 && most * 1.01 < least;
    const usual = body.length ? median(body.map((l) => l.step)) : 0;
    const near = em * (usual > em * LEADING ? LEADING : SAME_ROW);

    const rows: Line[][] = [[lines[0]!]];
    lines.slice(1).forEach((line, i) => {
      const [above, step] = [lines[i]!, steps[i]!];
      const isHead = i + 1 < headLines;
      const goesOn =
        i + 1 !== headLines &&
        !this.isWide(this.rulesBetween(above, line)) &&
        (step < near ||
          (isHead
            ? this.goesOnInHead(above, line)
            : this.goesOn(above, line, isSpaced ? step < (most + least) / 2 : null)));
      if (goesOn) rows.at(-1)!.push(line);
      else rows.push([line]);
      if (isHead) this.headRows = rows.length;
    });
    return rows;
  }

  /** Lines of headers belong together unless something is drawn between them, or one is a title. */
  private goesOnInHead(above: Line, line: Line): boolean {
    if (this.rulesBetween(above, line).length) return false;
    const head = this.lines.slice(0, this.headLines);
    if (head.slice(1).some((l, i) => this.rulesBetween(head[i]!, l).length)) return true;
    return this.chunks.get(above)!.every((chunk) => {
      const [first, last] = this.spanOf(chunk);
      return first === last;
    });
  }

  /** Whether a line only goes on with the row above. `isClose` is null where distances do not tell. */
  private goesOn(above: Line, line: Line, isClose: boolean | null): boolean {
    const inColumn = (l: Line, c: number) => l.words.filter((w) => this.columnOf(w) === c);
    const places = [...new Set(line.words.map(this.columnOf))].map((c) => ({
      ...{ c, before: inColumn(above, c), now: inColumn(line, c) },
    }));
    const isNote = (words: Word[]) => words[0]!.text.startsWith("(");
    // A number below a number is the next row.
    if (places.some((p) => isNumber(p.before) && isNumber(p.now) && !isNote(p.now))) return false;
    if (isClose !== null) return isClose;
    if (places.some((p) => p.c === 0 || !p.before.length)) return false;
    if (places.every((p) => isNote(p.now) || p.before.at(-1)!.text.endsWith(","))) return true;
    if (places.length === 1 && !isNumber(places[0]!.now))
      if (new Set(above.words.map(this.columnOf)).size > 2) return true;
    // In columns of text, the next word did not fit into the line above.
    return places.every(({ c, before, now }) => {
      const [from, to] = this.extents[c]!;
      const room = to - before.at(-1)!.x1 - this.em * 0.45;
      return !isNumber(now) && to - from > this.em * 10 && room < now[0]!.x1 - now[0]!.x0;
    });
  }

  /** The columns whose content something covers, and not one that it only touches. */
  private spanOf(chunk: Bounds): [number, number] {
    const own = this.columnOf(chunk);
    const covered = this.extents.flatMap(([x0, x1], c) => {
      const shared = Math.min(chunk.x1, x1) - Math.max(chunk.x0, x0);
      return c === own || shared > Math.min(x1 - x0, chunk.x1 - chunk.x0) / 2 ? c : [];
    });
    return [covered[0]!, covered.at(-1)!];
  }

  private withSpans(start: Table, rows: Line[][]): Table {
    let table = start;
    const { headRows, extents, box } = this;
    const width = this.columns.length + 1;
    const at = (row: number, column: number) => ({ row, column, toRow: row, toColumn: column });
    const cellAt = (row: number, column: number): Cell =>
      table.cells.find((c) => meet(rangeOf(c), at(row, column)))!;
    const merge = (row: number, column: number, toRow: number, toColumn: number) => {
      table = merged(table, { row, column, toRow, toColumn });
    };
    const says = new Set(
      rows.flatMap((row, r) => row.flatMap((l) => l.words.map((w) => `${r} ${this.columnOf(w)}`))),
    );
    const isEmpty = (c: Cell) => {
      const { row, toRow, column, toColumn } = rangeOf(c);
      for (let r = row; r <= toRow; r++)
        for (let k = column; k <= toColumn; k++) if (says.has(`${r} ${k}`)) return false;
      return true;
    };

    rows.forEach((row, r) => {
      const chunks = row.flatMap((line) => this.chunks.get(line)!);
      const isLabel = chunks.length === row.length && chunks.every((c) => !this.spanOf(c)[0]);
      // Something in the first column alone is the title of the rows below it.
      const isTitle = r >= headRows && r < rows.length - 1 && width > 1 && isLabel;
      if (isTitle) merge(r, 0, r, width - 1);
      for (const chunk of isTitle ? [] : chunks) {
        const [first, last] = this.spanOf(chunk);
        const inside = row
          .flatMap((line) => line.words)
          .filter((w) => w.x0 >= chunk.x0 && w.x1 <= chunk.x1);
        // Right above the numbers, each column has its own header, however close they stand.
        const isEach =
          r === headRows - 1 &&
          new Set(inside.map(this.columnOf)).size === last - first + 1 &&
          !inside.some((w) => this.columns.some((x) => w.x0 < x - 1 && w.x1 > x + 1));
        if (!isEach) merge(r, first, r, last);
      }
    });

    for (let r = 0; r < headRows; r++) {
      const row = rows[r]!;
      const chunks = row.flatMap((line) => this.chunks.get(line)!);
      // A line below some of the columns is drawn below the title of all of them.
      const edges = edgesOf(table, "column");
      for (const rule of rows[r + 1] ? this.rulesBetween(row.at(-1)!, rows[r + 1]![0]!) : []) {
        if (rule.x1 - rule.x0 > box.w * WIDE) continue;
        const under = edges.slice(1).flatMap((end, c) => {
          const middle = (edges[c]! + end) / 2;
          return rule.x0 < middle && rule.x1 > middle ? c : [];
        });
        const titles = chunks.filter((c) => under.includes(this.columnOf(c)));
        if (under.length > 1 && titles.length <= row.length) merge(r, under[0]!, r, under.at(-1)!);
      }
      // A title in the middle of several columns, with nothing beside it, belongs to all of them.
      const isFree = (c: number) =>
        extents[c] && !chunks.some((chunk) => this.columnOf(chunk) === c) && isSingle(cellAt(r, c));
      for (const [first, last] of chunks.map((c) => this.spanOf(c))) {
        const own = chunks.filter((c) => this.spanOf(c).join() === [first, last].join());
        const middle = (Math.min(...own.map((c) => c.x0)) + Math.max(...own.map((c) => c.x1))) / 2;
        let best = { off: Infinity, from: first, to: last };
        for (let from = first; from === first || isFree(from); from--)
          for (let to = last; to === last || isFree(to); to++) {
            const center = (extents[from]![0] + extents[to]![1]) / 2;
            const off = Math.abs(center - middle) + (to - from) * this.em * 0.3;
            if (off < best.off) best = { off, from, to };
          }
        merge(r, best.from, r, best.to);
      }
    }

    // Headers of one column go down to the numbers, over places where nothing else stands.
    const hasTitles = table.cells.some((c) => c.row < headRows && c.column_span! > 1);
    for (let column = 0; column < width; column++)
      for (let r = 0; r + 1 < headRows; r++) {
        const [above, below] = [cellAt(r, column), cellAt(r + 1, column)];
        if (above === below || above.column_span! > 1 || below.column_span! > 1) continue;
        const rules = this.rulesBetween(rows[r]!.at(-1)!, rows[r + 1]![0]!);
        const middle = (extents[column]![0] + extents[column]![1]) / 2;
        const isOpen = rules.length > 0 && !rules.some((l) => l.x0 < middle && l.x1 > middle);
        if (isOpen || !hasTitles || isEmpty(above) || isEmpty(below))
          merge(above.row, column, r + 1, column);
      }

    // The first column says what rows belong to, until it says something else.
    let from = -1;
    for (let r = headRows; r < rows.length && width > 2; r++) {
      const cell = cellAt(r, 0);
      if (cell.column_span! > 1) from = -1;
      else if (!isEmpty(cell)) from = r;
      else if (from >= 0) merge(from, 0, r, 0);
    }
    return table;
  }
}

const isSingle = (c: Cell) => c.column_span === 1 && c.row_span === 1;
const median = (all: number[]): number => all.toSorted((a, b) => a - b)[all.length >> 1]!;
/** Lines as a table can have them: one after the other, and inside the box. */
const rising = (lines: number[], end: number): number[] =>
  lines
    .map((line) => Math.round(line * 100) / 100)
    .filter((line, i, all) => line > (all[i - 1] ?? 0) && line < end);

/** Whether words are mostly digits and signs. */
function isNumber(words: readonly Word[]): boolean {
  const text = words.map((w) => w.text).join("");
  return (text.match(/[\d.,%()±<>=–-]/g)?.length ?? 0) > text.length / 2;
}

function linesOf(words: readonly Word[], em: number): Line[] {
  const lines: Line[] = [];
  const open = (w: Word) => lines.push({ y: middleY(w), y0: w.y0, y1: w.y1, words: [w] });
  const add = (line: Line, w: Word) => {
    line.words.push(w);
    line.y0 = Math.min(line.y0, w.y0);
    line.y1 = Math.max(line.y1, w.y1);
  };
  const sorted = words.toSorted((a, b) => middleY(a) - middleY(b));
  const isSmall = (w: Word) => w.y1 - w.y0 < em * 0.8;
  for (const w of sorted.filter((w) => !isSmall(w))) {
    const line = lines.at(-1);
    if (line && middleY(w) - line.y < em * SAME_LINE) {
      line.y += (middleY(w) - line.y) / (line.words.length + 1);
      add(line, w);
    } else open(w);
  }
  // Small letters above or below a line belong to it.
  for (const w of sorted.filter(isSmall)) {
    const line = lines.find(
      (l) => Math.abs(l.y - middleY(w)) < em * 0.7 && w.y1 > l.y0 && w.y0 < l.y1,
    );
    if (line) add(line, w);
    else open(w);
  }
  for (const line of lines) line.words.sort((a, b) => a.x0 - b.x0);
  return lines.sort((a, b) => a.y - b.y);
}

function chunksOf({ words }: Line, gap: number): Bounds[] {
  const all: Bounds[] = [];
  for (const { x0, y0, x1, y1 } of words) {
    const last = all.at(-1);
    if (last && x0 - last.x1 < gap) last.x1 = Math.max(last.x1, x1);
    else all.push({ x0, y0, x1, y1 });
  }
  return all;
}

/** The gaps that at most so many lines run over, from where to where. */
function gapsOf(
  lines: readonly Line[],
  em: number,
  least: number,
  most: number,
): [number, number][] {
  const edges = lines
    .flatMap((line) => chunksOf(line, em * 0.35))
    .flatMap(({ x0, x1 }) => [
      { x: x0, by: 1 },
      { x: x1, by: -1 },
    ])
    .sort((a, b) => a.x - b.x || a.by - b.by);
  const gaps: [number, number][] = [];
  let count = 0;
  let from: number | null = null;
  for (const { x, by } of edges) {
    const before = count;
    count += by;
    if (before > most && count <= most) from = x;
    if (before <= most && count > most && from !== null) {
      if (x - from >= least) gaps.push([from, x]);
      from = null;
    }
  }
  return gaps;
}

/** Where the pieces of ruled lines meet, or where lines go down through the table. */
function meetings(ruled: readonly Bounds[], { w, h }: Box, em: number): number[] {
  const near = <T>(all: Map<number, T>, n: number) =>
    [...all.keys()].find((key) => Math.abs(key - n) < 1) ?? n;
  const across = new Map<number, Bounds[]>();
  const down = new Map<number, number>();
  for (const r of ruled) {
    if (r.x1 - r.x0 > r.y1 - r.y0) {
      const y = near(across, middleY(r));
      across.set(y, [...(across.get(y) ?? []), r]);
    } else {
      const x = near(down, middleX(r));
      down.set(x, (down.get(x) ?? 0) + r.y1 - r.y0);
    }
  }
  const met = [...across.values()].flatMap((pieces) => {
    const sorted = pieces.toSorted((a, b) => a.x0 - b.x0);
    return sorted.slice(1).flatMap((r, i) => (Math.abs(r.x0 - sorted[i]!.x1) < 1.5 ? r.x0 : []));
  });
  const long = [...down].filter(([, length]) => length > h / 2).map(([x]) => x);
  const found: number[] = [];
  for (const x of [...met, ...long].sort((a, b) => a - b))
    if (x > em / 2 && x < w - em / 2 && x - (found.at(-1) ?? -em) >= em / 2) found.push(x);
  return found;
}

/** Where a line in this gap cuts the fewest words, such as those of headers and titles. */
function clearest([from, to]: [number, number], lines: readonly Line[]): number {
  const words = lines.flatMap((l) => l.words).filter((w) => w.x1 > from && w.x0 < to);
  const edges = [from, to, ...words.flatMap((w) => [w.x0, w.x1])]
    .filter((x) => x >= from && x <= to)
    .sort((a, b) => a - b);
  let best = { cut: Infinity, wide: 0, at: (from + to) / 2 };
  for (let i = 1; i < edges.length; i++) {
    const wide = edges[i]! - edges[i - 1]!;
    const at = edges[i - 1]! + wide / 2;
    const cut = words.filter((w) => w.x0 < at && w.x1 > at).length;
    if (wide > 0.5 && (cut < best.cut || (cut === best.cut && wide > best.wide)))
      best = { cut, wide, at };
  }
  return best.at;
}

/** How much of a width lines cover together. */
function coverOf(rules: readonly Bounds[], width: number): number {
  let [end, sum] = [0, 0];
  for (const { x0, x1 } of rules.toSorted((a, b) => a.x0 - b.x0)) {
    sum += Math.max(0, Math.min(x1, width) - Math.max(x0, end));
    end = Math.max(end, x1);
  }
  return sum / width;
}
