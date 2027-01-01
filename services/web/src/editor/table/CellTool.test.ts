import { beforeEach, expect, it, vi } from "vitest";
import type { Schemas } from "@/api/client";
import { Board } from "../canvas/board";
import { formOf } from "../canvas/draw";
import type { Point } from "../canvas/geometry";
import type { StageEvent } from "../canvas/stage";
import { MemoryServer } from "../memory";
import { EditorSession } from "../session";
import type { Payloads, Workspace } from "../types";
import { CellTool } from "./CellTool";
import { placesOf } from "./grid";

beforeEach(() => {
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {} }));
  vi.stubGlobal("Path2D", class { rect() {} moveTo() {} lineTo() {} closePath() {} }); // biome-ignore format: a stand-in
  const nothing = new Proxy({}, { get: () => () => true, set: () => true });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(nothing as never);
});

/** A table from (20, 20) to (180, 100), with the letters a to f in two rows and three columns. */
function open(readOnly = false) {
  const cells = [..."abcdef"].map((text, i) => ({ text, row: Math.floor(i / 3), column: i % 3 }));
  const data = { x: 20, y: 20, w: 160, h: 80, row_lines: [40], column_lines: [50, 100], cells };
  const table = { ...{ id: "a", class_id: "table", kind: "table", data, attributes: {} } };
  const task = new MemoryServer().add(
    { id: "p" } as Schemas["ProjectDetail"],
    {
      task: { id: "t", state: "todo", round: 1 },
      project: { id: "p", name: "Tables", instructions: "", workflow: {} },
      item: { id: "i", key: "a.jpg", modality: "image", content: null },
      response_order: [],
      label_schema: {
        classes: [{ id: "table", name: "Table", color: "#D55E00", kinds: ["table"] }],
      },
      work: { id: "a", stage: "annotate", state: "active", version: 0, active_ms: 0 },
      annotations: [{ ...table, source: "human", edited: false }],
      others: [],
      comments: [],
    } as unknown as Workspace,
  );
  const session = new EditorSession({ ...task.workspace(), ...(readOnly && { work: null }) });
  const board = new Board(session, document.createElement("div"));
  Object.assign(board.stage, { width: 200, height: 200, view: { scale: 1, x: 0, y: 0 } });
  const tool = new CellTool(board);
  board.parts = tool;
  session.select(["a"]);
  const event = (point: Point, more = {}) =>
    ({ point, screen: point, trail: [point], ...more }) as unknown as StageEvent;
  const drag = (from: Point, to: Point, more = {}) => {
    board.shapes.forEach(formOf); // as when they are drawn
    board.move(event(from, more), false);
    board.down(event(from, more));
    if (from !== to) board.move(event(to, more), true);
    board.up(event(to, more));
  };
  const press = (at: Point, more = {}) => drag(at, at, more);
  const now = () => session.state.labels.get("a")!.data as Payloads["table"];
  const said = () =>
    placesOf(now()).map((row) => row.map((cell) => cell?.text || "-").join(" ")) as string[];
  return { session, board, tool, drag, press, now, said, event };
}

it("moves a line that somebody drags, and removes the one that was clicked twice", () => {
  const { board, drag, press, now, said, event, session } = open();
  drag([70, 40], [90, 50]);
  expect(now().column_lines).toEqual([70, 100]);
  press([40, 60]);
  board.double(event([40, 60]));
  expect([now().row_lines, said()]).toEqual([[], ["a d b e c f"]]);
  session.undo();
  expect(said()).toEqual(["a b c", "d e f"]);
});

it("adds a line where somebody clicks beside the table, and Backspace takes it back", () => {
  const { tool, press, now, said } = open();
  press([150, 10]);
  expect(now().column_lines).toEqual([50, 100, 130]);
  expect(said()).toEqual(["a b c -", "d e f -"]);
  press([8, 40]);
  expect(now().row_lines).toEqual([20, 40]);
  tool.removeLine();
  expect(now().row_lines).toEqual([40]);
});

it("merges the cells that somebody drags over, and splits them with the same key", () => {
  const { tool, drag, now, said } = open();
  drag([40, 40], [90, 40]);
  tool.mergeOrSplit();
  expect(now().cells[0]).toMatchObject({ text: "a b", column_span: 2 });
  expect(tool.splits).toBe(true);
  tool.mergeOrSplit();
  expect(said()).toEqual(["a b - c", "d e f"]);
});

it("walks through the cells, goes over merged ones at once, and ends after the last", () => {
  const { tool, drag, press } = open();
  drag([40, 40], [90, 40]);
  tool.mergeOrSplit();
  press([40, 40]);
  tool.walk(1, 0);
  expect(tool.cell?.text).toBe("c");
  tool.walk(0, 1, true);
  expect(tool.chosen.range).toEqual({ row: 0, column: 2, toRow: 1, toColumn: 2 });
  press([150, 80]);
  tool.write("last");
  tool.goOn(1);
  expect(tool.chosen.range).toBeNull();
});

it("makes the rows of the chosen cells headers", () => {
  const { tool, press, now } = open();
  press([90, 40]);
  tool.head("row");
  expect(now().cells.map((c) => c.header ?? "")).toEqual([..."ccc"].map(() => "column").concat("", "", "")); // biome-ignore format: short
});

/** Given the tool for new tables in hand, a drag from inside a selected table begins no other one. */
it("is meant inside the selected table, and beside it only as far as lines are added", () => {
  const { session, drag } = open();
  session.pickClass("table");
  drag([40, 40], [90, 80]);
  expect(session.state.labels.size).toBe(1);
  drag([20, 130], [90, 190]);
  expect(session.state.labels.size).toBe(2);
});

it("lets people who only look read the cells, and changes nothing", () => {
  const { tool, drag, press, now } = open(true);
  press([90, 40]);
  expect(tool.cell?.text).toBe("b");
  drag([70, 40], [90, 50]);
  press([150, 10]);
  expect(now().column_lines).toEqual([50, 100]);
});
