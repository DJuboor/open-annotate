/**
 * Corrects the selected table on the page, whichever tool is in hand: drag a line, click beside the
 * table to add one, double-click one to remove it, and drag over cells to choose them. What can be
 * done with chosen cells is here too, because keys and the table beside the page do the same.
 */
import { createStore } from "zustand/vanilla";
import type { Board, Parts } from "../canvas/board";
import { ACTIVE, toScreen, type View } from "../canvas/draw";
import type { Point } from "../canvas/geometry";
import type { StageEvent, StageSize } from "../canvas/stage";
import {
  boxOf,
  type Cell,
  cellAt,
  countOf,
  edgesOf,
  headed,
  inTable,
  linesOf,
  meet,
  merged,
  onPage,
  placeAt,
  placesOf,
  type Range,
  rangeOf,
  type Side,
  separated,
  type Table,
  wholeCells,
  withLine,
  withLineAt,
  withoutLine,
} from "./grid";

interface Line {
  readonly side: Side;
  readonly index: number;
}
interface Place {
  readonly row: number;
  readonly column: number;
}
/** What is chosen in which table. */
interface Chosen {
  readonly id: string | null;
  /** Where choosing began, which is the cell that gets what somebody types. */
  readonly from: Place;
  readonly range: Range | null;
  readonly line: Line | null;
  /** Goes up when somebody wants to change a text instead of replacing it. */
  readonly edits: number;
}

const NEAR = 5; // pixels of the screen beside a line that are still on it
const STRIP = 20; // pixels beside the table where a click adds a line
const NONE = { from: { row: 0, column: 0 }, range: null, line: null };

/** From one place to another, whichever comes first. */
const between = (a: Place, b: Place): Range => ({
  row: Math.min(a.row, b.row),
  column: Math.min(a.column, b.column),
  toRow: Math.max(a.row, b.row),
  toColumn: Math.max(a.column, b.column),
});

export class CellTool implements Parts {
  readonly makes = [];
  readonly hint = "";
  readonly busy = false;
  readonly store = createStore<Chosen>()(() => ({ id: null, edits: 0, ...NONE }));
  /** The line under the pointer, or the place for a new one. */
  private over: Line | { side: Side; at: number } | null = null;
  /** A line that moves, and the table as it was before; or else cells are being chosen. */
  private drag: { table: Table; line: Line } | "cells" | null = null;
  private moved = false;
  private at: Point | null = null;

  constructor(private readonly board: Board) {}

  /** The table that is selected, as it looks now. */
  get table(): { id: string; data: Table } | null {
    const { selected } = this.board.session.state;
    const [id] = selected;
    const shape = id && selected.size === 1 ? this.board.shape(id) : undefined;
    return shape?.kind === "table" ? shape : null;
  }

  /** What is chosen in the selected table. Undoing can take away rows that were chosen. */
  get chosen(): Pick<Chosen, "from" | "range" | "line"> {
    const { table } = this;
    const { id, from, range, line } = this.store.getState();
    if (!table || id !== table.id) return NONE;
    const [rows, columns] = [countOf(table.data, "row"), countOf(table.data, "column")];
    const isThere = range && range.toRow < rows && range.toColumn < columns;
    const isLine = line && line.index < linesOf(table.data, line.side).length;
    return { from, range: isThere ? range : null, line: isLine ? line : null };
  }

  get advice(): string | null {
    if (!this.table) return null;
    return this.board.state.touch
      ? "Drag a line to move it. Tap a cell to correct it"
      : "Drag a line to move it, double-click to remove it. Click above or left of the table to add one";
  }

  get cursor(): string {
    const { over, drag } = this;
    if (over && "at" in over) return "copy";
    const line = drag && drag !== "cells" ? drag.line : (over as Line | null);
    if (!line || drag === "cells") return "cell";
    const turned = Math.round((this.table?.data.r ?? 0) / 90) % 2 === 1;
    return (line.side === "row") !== turned ? "row-resize" : "col-resize";
  }

  get aim(): Point | null {
    return this.drag && this.drag !== "cells" && this.moved ? this.at : null;
  }

  // --- What is under the pointer -----------------------------------------------------------------

  private lineAt(table: Table, point: Point): Line | null {
    const place = placeAt(table, point);
    if (!place || this.board.session.state.readOnly) return null;
    const places = placesOf(table);
    const [x, y] = inTable(table, point);
    let found: Line | null = null;
    let least = this.board.reach(NEAR);
    for (const side of ["row", "column"] as const) {
      const [along, others] = side === "row" ? [y, place.column] : [x, place.row];
      const edges = edgesOf(table, side);
      for (let index = 0; index + 2 < edges.length; index++) {
        const [before, line, after] = [edges[index]!, edges[index + 1]!, edges[index + 2]!];
        const away = Math.abs(along - line);
        // Between two lines there is always room to mean the cell.
        if (away > least || away > Math.min(line - before, after - line) / 3) continue;
        const [one, other] =
          side === "row"
            ? [places[index]![others], places[index + 1]![others]]
            : [places[others]![index], places[others]![index + 1]];
        if (one === other) continue; // a cell goes over it here
        [found, least] = [{ side, index }, away];
      }
    }
    return found;
  }

  /** Right beside the table, where a click adds a line. */
  private stripAt(table: Table, point: Point): { side: Side; at: number } | null {
    const { state, session } = this.board;
    if (session.state.readOnly || state.touch) return null;
    const [x, y] = inTable(table, point);
    const strip = this.board.px(STRIP);
    if (x < 0 && x > -strip && y > 0 && y < table.h) return { side: "row", at: y };
    return y < 0 && y > -strip && x > 0 && x < table.w ? { side: "column", at: x } : null;
  }

  takes({ point }: StageEvent): boolean {
    const { table } = this;
    if (!table) return false;
    if (this.stripAt(table.data, point) || this.lineAt(table.data, point)) return true;
    // A label that lies in the table is meant when the pointer is on it.
    const [first] = this.board.under(point);
    return !!placeAt(table.data, point) && (!first || first.id === table.id);
  }

  drags({ point }: StageEvent): boolean {
    return !!this.table && !!this.lineAt(this.table.data, point);
  }

  // --- The pointer ---------------------------------------------------------------------------------

  down(event: StageEvent): void {
    const { table } = this;
    if (!table) return;
    this.moved = false;
    const strip = this.stripAt(table.data, event.point);
    if (strip) return this.addLine(strip.side, strip.at);
    const line = this.lineAt(table.data, event.point);
    if (line) {
      this.drag = { table: table.data, line };
      return this.choose({ line });
    }
    const place = placeAt(table.data, event.point);
    if (!place) return;
    this.drag = "cells";
    const before = this.cell;
    if (event.shift && before) this.reachTo(place);
    else this.chooseCell(place);
    // The first tap shows what the cell says, and another one changes it.
    if (event.touch && before && before === this.cell) this.edit();
  }

  move(event: StageEvent, held: boolean): void {
    const { table, drag } = this;
    if (!table) return;
    if (!held || !drag) {
      this.over = this.stripAt(table.data, event.point) ?? this.lineAt(table.data, event.point);
      this.board.session.hover(null);
      return;
    }
    if (drag === "cells") {
      const place = placeAt(table.data, event.point);
      if (place) this.reachTo(place);
      return;
    }
    this.moved = true;
    this.at = event.point;
    this.board.preview(new Map([[table.id, this.dragged(drag, event.point)]]));
  }

  private dragged({ table, line }: { table: Table; line: Line }, point: Point): Table {
    const [x, y] = inTable(table, point);
    return withLineAt(table, line.side, line.index, line.side === "row" ? y : x);
  }

  up(event: StageEvent): void {
    const { table, drag } = this;
    this.drag = null;
    if (!table || !drag || drag === "cells") return;
    if (this.moved) this.change(this.dragged(drag, event.point));
    if (event.touch) this.over = null;
  }

  double({ point }: StageEvent): void {
    const { table } = this;
    if (!table || this.board.session.state.readOnly) return;
    if (this.lineAt(table.data, point)) this.removeLine();
    else if (placeAt(table.data, point)) this.edit();
  }

  /** Forgets what the pointer was doing, and not what is chosen. */
  cancel(): void {
    if (this.drag && this.drag !== "cells") this.board.preview(new Map());
    this.drag = null;
    this.over = null;
  }

  // --- Choosing ------------------------------------------------------------------------------------

  private choose(part: Partial<Chosen>): void {
    this.store.setState({ id: this.table?.id ?? null, ...NONE, ...part });
    this.board.stage.redraw("overlay");
  }

  /** Nothing is chosen, only the table as a whole. */
  clear(): void {
    this.choose({});
  }

  chooseCell(place: Place): void {
    const { table } = this;
    const cell = table && cellAt(table.data, place.row, place.column);
    if (cell) this.choose({ from: place, range: rangeOf(cell) });
  }

  /** Chooses everything from where choosing began up to a place. */
  reachTo(place: Place): void {
    const { table } = this;
    const { from } = this.chosen;
    if (table) this.choose({ from, range: wholeCells(table.data, between(from, place)) });
  }

  /** The cell that typing writes to. */
  get cell(): Cell | undefined {
    const { from, range } = this.chosen;
    return this.table && range ? cellAt(this.table.data, from.row, from.column) : undefined;
  }

  /** An arrow key: the cell beside this one, or with `more` also that one. */
  walk(dx: number, dy: number, more = false): void {
    const { table, cell } = this;
    if (!table) return;
    if (!cell) return this.chooseCell({ row: 0, column: 0 });
    const { from, range } = this.chosen;
    const [rows, columns] = [countOf(table.data, "row"), countOf(table.data, "column")];
    // The far side of what is chosen moves, and the other one stays where choosing began.
    const now = more ? range! : rangeOf(cell);
    const row = dy > 0 ? now.toRow + 1 : dy < 0 ? now.row - 1 : from.row;
    const column = dx > 0 ? now.toColumn + 1 : dx < 0 ? now.column - 1 : from.column;
    if (row < 0 || column < 0 || row >= rows || column >= columns) return;
    if (!more) return this.chooseCell({ row, column });
    const far = {
      row: dy ? row : now.row < from.row ? now.row : now.toRow,
      column: dx ? column : now.column < from.column ? now.column : now.toColumn,
    };
    this.reachTo(far);
  }

  /** The next cell as people read, or the one before. After the last one, the table is done. */
  goOn(by: 1 | -1): void {
    const { table, cell } = this;
    if (!table || !cell) return;
    const next = table.data.cells[table.data.cells.indexOf(cell) + by];
    if (next) this.chooseCell(next);
    else this.clear();
  }

  /** Somebody wants to change the text of the cell. */
  edit(): void {
    this.store.setState(({ edits }) => ({ edits: edits + 1 }));
  }

  // --- Changing ------------------------------------------------------------------------------------

  private change(next: Table, merge?: string): void {
    const { table } = this;
    if (table && next !== table.data) this.board.apply(new Map([[table.id, next]]), merge);
  }

  private addLine(side: Side, at: number): void {
    const { data } = this.table!;
    const index = linesOf(data, side).filter((line) => line < at).length;
    const next = withLine(data, side, at);
    if (next === data) return;
    this.change(next);
    this.choose({ line: { side, index } });
    this.over = null;
  }

  removeLine(): void {
    const [{ line }, { table }] = [this.chosen, this];
    if (!line || !table) return;
    this.over = null;
    this.clear();
    this.change(withoutLine(table.data, line.side, line.index));
  }

  /** Moves the chosen line, for those who work with keys. */
  nudge(by: number): void {
    const [{ line }, { table }] = [this.chosen, this];
    if (!line || !table) return;
    const at = linesOf(table.data, line.side)[line.index]! + by;
    this.change(withLineAt(table.data, line.side, line.index, at), "line");
  }

  /** Whether the chosen cells are one that goes over several places, which can be split. */
  get splits(): boolean {
    const [{ range }, { cell }] = [this.chosen, this];
    if (!range || !cell) return false;
    const isOne = Object.entries(rangeOf(cell)).every(([k, n]) => range[k as keyof Range] === n);
    return isOne && (range.row < range.toRow || range.column < range.toColumn);
  }

  /** Makes one cell of the chosen ones, or several again of one that goes over several places. */
  mergeOrSplit(): void {
    const [{ range, from }, { table }] = [this.chosen, this];
    if (!range || !table || (range.row === range.toRow && range.column === range.toColumn)) return;
    const next = this.splits ? separated(table.data, range) : merged(table.data, range);
    this.change(next);
    this.choose({ from, range });
  }

  /** Whether all chosen cells are headers of this kind already. */
  isHeaded(side: Side): boolean {
    return this.cell?.header === (side === "row" ? "column" : "row");
  }

  /** Makes the chosen rows or columns headers, or takes that back. */
  head(side: Side): void {
    const [{ range }, { table }] = [this.chosen, this];
    if (range && table) this.change(headed(table.data, side, range));
  }

  /** What a cell says from now on. Without a cell, all chosen ones become empty. */
  write(text: string, place?: Place): void {
    const [{ range }, { table }] = [this.chosen, this];
    const cell = place && table && cellAt(table.data, place.row, place.column);
    const isMeant = (c: Cell) => (place ? c === cell : !!range && meet(rangeOf(c), range));
    if (!table) return;
    const clean = text.replace(/\s+/g, " ").trim() || null;
    if (table.data.cells.every((c) => !isMeant(c) || (c.text || null) === clean)) return;
    const cells = table.data.cells.map((c) => (isMeant(c) ? { ...c, text: clean } : c));
    this.change({ ...table.data, cells });
  }

  // --- Drawing -------------------------------------------------------------------------------------

  paint(ctx: CanvasRenderingContext2D, view: View, size: StageSize): void {
    const { table, over, drag } = this;
    if (!table) return;
    const { range, line } = this.chosen;
    const { data } = table;
    ctx.setTransform(size.ratio, 0, 0, size.ratio, 0, 0);
    const path = (...points: Point[]) => {
      ctx.beginPath();
      for (const [i, point] of points.entries()) {
        const [x, y] = toScreen(view, onPage(data, point));
        if (i) ctx.lineTo(x, y);
        else ctx.moveTo(x, y);
      }
    };
    const stroke = (wide: number) => {
      ctx.strokeStyle = "rgb(255 255 255 / 0.9)";
      ctx.lineWidth = wide + 2;
      ctx.stroke();
      ctx.strokeStyle = ACTIVE;
      ctx.lineWidth = wide;
      ctx.stroke();
    };
    const across = (side: Side, at: number, before = 0) =>
      side === "row" ? path([-before, at], [data.w, at]) : path([at, -before], [at, data.h]);
    if (range) {
      const [x0, x1] = [range.column, range.toColumn + 1].map((i) => edgesOf(data, "column")[i]!);
      const [y0, y1] = [range.row, range.toRow + 1].map((i) => edgesOf(data, "row")[i]!);
      path([x0!, y0!], [x1!, y0!], [x1!, y1!], [x0!, y1!]);
      ctx.closePath();
      ctx.fillStyle = ACTIVE;
      ctx.globalAlpha = 0.14;
      ctx.fill();
      ctx.globalAlpha = 1;
      stroke(2);
    }
    for (const shown of [line, over]) {
      if (!shown || (shown === over && drag)) continue;
      if ("at" in shown) {
        const strip = this.board.px(STRIP / 2);
        ctx.setLineDash([5, 4]);
        across(shown.side, shown.at, strip);
        stroke(1.5);
        ctx.setLineDash([]);
        const knob: Point = shown.side === "row" ? [-strip, shown.at] : [shown.at, -strip];
        drawPlus(ctx, toScreen(view, onPage(data, knob)));
      } else {
        const at = linesOf(data, shown.side)[shown.index];
        if (at === undefined) continue;
        across(shown.side, at);
        stroke(shown === line ? 2.5 : 1.5);
      }
    }
  }

  /** Where the chosen cells are on the page. */
  get bounds() {
    const [{ range }, { table }] = [this.chosen, this];
    return range && table ? boxOf(table.data, range) : null;
  }
}

function drawPlus(ctx: CanvasRenderingContext2D, [x, y]: Point): void {
  ctx.beginPath();
  ctx.arc(x, y, 7, 0, 7);
  ctx.fillStyle = ACTIVE;
  ctx.fill();
  ctx.beginPath();
  ctx.moveTo(x - 3.5, y);
  ctx.lineTo(x + 3.5, y);
  ctx.moveTo(x, y - 3.5);
  ctx.lineTo(x, y + 3.5);
  ctx.strokeStyle = "#fff";
  ctx.lineWidth = 1.5;
  ctx.stroke();
}
