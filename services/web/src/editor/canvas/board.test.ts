import { beforeEach, expect, it, vi } from "vitest";
import type { Schemas } from "@/api/client";
import { MemoryServer } from "../memory";
import { EditorSession } from "../session";
import type { Label, Payloads, Workspace } from "../types";
import { Board } from "./board";
import { formOf } from "./draw";
import type { Point } from "./geometry";
import { measure } from "./mask";
import type { StageEvent } from "./stage";
import { SmartTool } from "./tools/smart";
import type { Segmenter, Subject } from "./tools/smart/segmenter";

beforeEach(() => {
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {} }));
  vi.stubGlobal("Path2D", class { rect() {} moveTo() {} lineTo() {} closePath() {} }); // biome-ignore format: a stand-in
  vi.stubGlobal("ImageData", class {});
  const nothing = new Proxy({}, { get: () => () => true, set: () => true });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(nothing as never);
});

/** A picture of 200 x 200 on the screen as large as it is, and a mouse. */
function open(annotations: object[] = [], more: object = {}) {
  const of = (id: string, ...kinds: string[]) => ({ id, name: id, color: "#D55E00", kinds });
  const task = new MemoryServer().add(
    { id: "p" } as Schemas["ProjectDetail"],
    {
      task: { id: "t", state: "todo", round: 1 },
      project: { id: "p", name: "Scans", instructions: "", workflow: {} },
      item: { id: "i", key: "a.jpg", modality: "image", content: null },
      response_order: [],
      label_schema: {
        classes: [
          of("car", "bbox"),
          of("bus", "bbox"),
          of("liver", "mask"),
          of("tumor", "mask"),
          of("roof", "polygon", "bbox"),
          of("shed", "polygon"),
          {
            ...of("person", "keypoints"),
            skeleton: {
              points: ["head", "foot"].map((id) => ({ id, name: id })),
              edges: [["head", "foot"]],
            },
          },
        ],
        ...more,
      },
      work: { id: "a", stage: "annotate", state: "active", version: 0, active_ms: 0 },
      annotations,
      others: [],
      comments: [],
    } as unknown as Workspace,
  );
  const session = new EditorSession(task.workspace());
  const host = document.createElement("div");
  document.body.append(host);
  const board = new Board(session, host);
  Object.assign(board.stage, { width: 200, height: 200, view: { scale: 1, x: 0, y: 0 } });
  const event = (point: Point) =>
    ({ point, screen: point, trail: [point] }) as unknown as StageEvent;
  const drag = (from: Point, to: Point) => {
    board.shapes.forEach(formOf); // as when they are drawn
    board.move(event(from), false);
    board.down(event(from));
    board.move(event(to), true);
    board.up(event(to));
  };
  const press = (point: Point, more: Partial<StageEvent> = {}) => {
    board.shapes.forEach(formOf);
    board.down({ ...event(point), ...more });
    board.up({ ...event(point), ...more });
  };
  const all = () => [...session.state.labels.values()] as Label[];
  const boxes = () => all().map((l) => l.data as Payloads["bbox"]);
  const areas = () =>
    Object.fromEntries(all().map((l) => [l.class_id, measure(l.data as Payloads["mask"]).area]));
  /** The names that are written on the picture while the pointer rests at a point. */
  const namesAt = (point: Point) => {
    const written: string[] = [];
    const ctx = new Proxy(
      {},
      {
        get: (_, name) =>
          name === "fillText" ? (text: string) => written.push(text) : () => ({ width: 9 }),
        set: () => true,
      },
    );
    board.shapes.forEach(formOf);
    board.move(event(point), false);
    const size = { width: 200, height: 200, ratio: 1 };
    board.paint(ctx as CanvasRenderingContext2D, board.stage.view, size);
    board.paintAtPointer(ctx as CanvasRenderingContext2D, board.stage.view, size);
    return written;
  };
  return { session, board, host, press, drag, boxes, areas, namesAt };
}

it("starts the next box close beside the one just drawn, and corrects that one at its corner", () => {
  const { session, board, drag, boxes } = open();
  session.pickClass("car");
  drag([10, 10], [60, 30]);
  drag([10, 33], [60, 50]);
  const first = { x: 10, y: 10, w: 50, h: 20 };
  expect(boxes()).toEqual([first, { x: 10, y: 33, w: 50, h: 17 }]);
  drag([58, 48], [68, 58]);
  expect(boxes()).toEqual([first, { x: 10, y: 33, w: 60, h: 27 }]);
  drag([71, 61], [61, 51]);
  expect(boxes()).toEqual([first, { x: 10, y: 33, w: 50, h: 17 }]);
  drag([56, 48], [100, 90]); // people who stand in a crowd overlap a little
  expect(boxes().at(-1)).toEqual({ x: 56, y: 48, w: 44, h: 42 });
  expect(board.state.tool).toBe("box");
});

it("begins with the tool for what a model found, and drags its corners with any other", () => {
  const { session, board, drag, boxes } = open([
    {
      id: "1",
      class_id: "roof",
      kind: "bbox",
      data: { x: 10, y: 10, w: 50, h: 40 },
      attributes: {},
      source: "model",
    },
  ]);
  session.pickClass("roof"); // is outlined first
  expect(board.state.tool).toBe("box");
  board.pickTool("polygon");
  session.select(["1"]);
  drag([60, 50], [70, 60]);
  expect(boxes()).toEqual([{ x: 10, y: 10, w: 60, h: 50 }]);
});

it("drags the sides of a box that somebody chose, with the box tool in hand", () => {
  const { session, board, drag, boxes } = open();
  session.pickClass("car");
  drag([10, 10], [60, 50]);
  drag([60, 30], [100, 60]); // the next one, from the side of the one just drawn
  expect(boxes()).toHaveLength(2);
  session.select([[...session.state.labels.keys()][0]!]); // in the list of labels
  drag([60, 30], [80, 32]);
  drag([40, 50], [41, 90]);
  expect(boxes()).toEqual([
    { x: 10, y: 10, w: 70, h: 80 },
    { x: 60, y: 30, w: 40, h: 30 },
  ]);
  expect(board.state.tool).toBe("box");
});

it("goes on drawing once V and a digit have corrected the label just drawn", () => {
  const { session, board, drag } = open();
  const now = () => [
    ...[...session.state.labels.values()].map((l) => l.class_id),
    board.state.tool,
  ];
  session.pickClass("car");
  drag([10, 10], [60, 30]);
  board.pickTool("select");
  session.pickClass("bus");
  expect(now()).toEqual(["bus", "box"]);
  session.pickClass("car"); // is for the next one
  expect(now()).toEqual(["bus", "box"]);
  board.pickTool("select");
  session.select(session.state.labels.keys());
  session.pickClass("car");
  expect(now()).toEqual(["car", "select"]); // they chose it, so they may do more with it
});

it("says that a joint is hidden with a right click on it, and opens the menu beside it", () => {
  const points = { head: [50, 50, 2], foot: [50, 150, 2] };
  const data = { points };
  const body = { id: "1", class_id: "person", kind: "keypoints", data, attributes: {} };
  const { session, board, press } = open([body]);
  session.select(["1"]);
  const seen = () =>
    Object.values((session.state.labels.get("1")!.data as Payloads["keypoints"]).points).map(
      (p) => p[2],
    );
  press([51, 51], { right: true });
  expect([seen(), board.hasMenu([51, 51])]).toEqual([[1, 2], false]);
  press([51, 51], { right: true });
  expect(seen()).toEqual([2, 2]);
  press([50, 100], { right: true });
  expect([seen(), board.hasMenu([50, 100])]).toEqual([[2, 2], true]);
});

it("gives an outline that waits to be kept the class that is chosen meanwhile", async () => {
  const { session, board, press } = open();
  const found = {
    kind: "polygon",
    data: { rings: [[[10, 10], [40, 10], [40, 40]]] }, // biome-ignore format: a triangle
    region: { x0: 0, y0: 0, x1: 200, y1: 200 },
    guesses: 1,
    agrees: true,
    outline: [],
  };
  const find = vi.fn(async () => found);
  const store = { getState: () => ({ phase: "ready", quick: false, sharp: false }) };
  const tool = new SmartTool(board, { store, find } as unknown as Segmenter);
  tool.subject = { key: "a", width: 200, height: 200 } as Subject;
  board.tools.set("smart", tool);
  board.pickTool("smart");
  session.store.setState({ activeClass: "roof" });
  press([20, 20]);
  await vi.waitFor(() => expect(board.state.buttons.finish).toBe("Keep"));
  session.pickClass("shed");
  board.press("finish");
  await vi.waitFor(() => expect(session.state.labels.size).toBe(1));
  expect([...session.state.labels.values()][0]!.class_id).toBe("shed");
});

it("makes, moves and sizes a box without a mouse", () => {
  const { session, board, host, boxes } = open();
  Object.defineProperties(host, { clientWidth: { value: 200 }, clientHeight: { value: 200 } });
  session.pickClass("car");
  board.placeBox();
  expect(boxes()).toEqual([{ x: 80, y: 80, w: 40, h: 40 }]);
  board.nudge(-10, 1);
  board.stretch(10, 0);
  board.stretch(0, -1);
  expect(boxes()).toEqual([{ x: 70, y: 81, w: 50, h: 39 }]);
  board.stretch(500, 0);
  expect(boxes()).toEqual([{ x: 70, y: 81, w: 130, h: 39 }]);
  session.select([]);
  const moveTo = vi.spyOn(board.stage, "moveTo");
  board.nudge(1, 0);
  expect(moveTo).toHaveBeenCalledWith({ scale: 1, x: -40, y: 0 });
});

it("names the box under the pointer while the tool for boxes is in hand", () => {
  const { session, board, namesAt } = open();
  session.add({ class_id: "bus", kind: "bbox", data: { x: 10, y: 10, w: 50, h: 60 } });
  session.pickClass("car");
  expect(board.state.tool).toBe("box");
  expect(namesAt([30, 30])).toEqual(["bus", "car"]); // and the class of the next one
  expect(namesAt([150, 150])).toEqual(["car"]);
});

it("drags the edge of a box that nobody selected before", () => {
  const { session, board, drag, boxes } = open();
  session.add({ class_id: "car", kind: "bbox", data: { x: 10, y: 10, w: 50, h: 60 } });
  board.pickTool("select");
  drag([60, 40], [80, 40]);
  expect(boxes()).toEqual([{ x: 10, y: 10, w: 70, h: 60 }]);
  expect(session.state.selected.size).toBe(1);
});

it("paints around other masks, over the one a stroke begins on, and goes on with its own class", () => {
  const { session, board, drag, areas } = open();
  board.set({ brush: { ...board.state.brush, size: 20 } });
  session.pickClass("liver");
  drag([50, 50], [50, 50]);
  const round = areas().liver!;
  session.pickClass("tumor");
  drag([65, 50], [65, 50]);
  expect(areas()).toEqual({ liver: round, tumor: expect.any(Number) });
  expect(areas().tumor).toBeLessThan(round);
  board.press("finish");
  drag([50, 50], [50, 50]); // inside of the liver, and beside the tumor
  expect([...session.state.labels.values()].map((l) => l.class_id)).toEqual([
    "liver",
    "tumor",
    "tumor",
  ]);
  board.press("finish");
  session.pickClass("liver");
  drag([45, 50], [30, 50]);
  expect(session.state.labels.size).toBe(3);
  expect(areas().liver).toBeGreaterThan(round);
});

it("draws again after the space key, also when the picture has the focus", () => {
  const { session, host } = open();
  session.pickClass("car");
  host.tabIndex = 0;
  host.focus();
  const press = (type: string) =>
    host.dispatchEvent(new KeyboardEvent(type, { code: "Space", bubbles: true }));
  press("keydown");
  expect(host.style.cursor).toBe("grab");
  press("keyup");
  expect(host.style.cursor).toBe("crosshair");
});

it("moves the picture with a drag where people only answer questions", () => {
  const { board } = open([], { classes: [] });
  expect([board.draws, board.panning]).toEqual([false, true]);
  // With a finger the picture moves as well, but a page scrolls, and Tab leads to the buttons.
  board.set({ touch: true });
  expect(board.panning).toBe(false);
  expect(board.scrollsAt({} as StageEvent)).toBe(true);
  expect(board.hasNext).toBe(false);
  expect(open().board.panning).toBe(false);
});

/** Given a short heading at the left of a page, the view comes closer and the page stays in the middle. */
it("keeps a page in the middle when it goes to something at its side", () => {
  const { stage } = open().board;
  const heading = { x0: 10, y0: 90, x1: 110, y1: 95 };
  Object.assign(stage, { size: { width: 400, height: 200 }, scrolls: true });
  stage.bring(heading, 0, true);
  expect(stage.view).toMatchObject({ scale: 1.5, x: 50 }); // 300 of 400 pixels are page
  stage.zoomInto(heading, 3); // wider than there is room, so its edge is at the one of the view
  expect(stage.view).toMatchObject({ scale: 3, x: 8 });
});

/** Given a number of four digits, a picture of it comes close, and a page only as close as it is read. */
it("leaves a short word on a page among the words that say what it is", () => {
  const { stage } = open().board;
  const word = { x0: 90, y0: 90, x1: 110, y1: 95 };
  Object.assign(stage, { size: { width: 400, height: 200 } });
  const closeTo = (isPage: boolean, isClose: boolean) => {
    Object.assign(stage, { scrolls: isPage, view: { scale: 1, x: 0, y: 0 } });
    stage.bring(word, 0, isClose);
    return stage.view.scale;
  };
  expect([closeTo(false, false), closeTo(false, true)]).toEqual([9, 9]);
  expect([closeTo(true, false), closeTo(true, true)]).toEqual([1.5, 1.5]);
});

/**
 * Given a line of a table with an amount in it that is as high as the line, a click on the amount
 * takes the amount, and one on the line beside it, or on its edge, takes the line.
 */
it("takes the smallest of the boxes whose edges are about equally close", () => {
  const box = (id: string, class_id: string, x: number, y: number, w: number, h: number) => ({
    ...{ id, class_id, kind: "bbox", data: { x, y, w, h }, attributes: {}, source: "human" },
  });
  const { session, press } = open([
    box("line", "car", 10, 50, 180, 12),
    box("amount", "bus", 150, 49, 30, 14), // its digits reach a little out of the line
  ]);
  const at = (x: number, y: number) => {
    press([x, y], { mod: true } as Partial<StageEvent>);
    return [...session.state.selected][0];
  };
  expect([at(165, 56), at(165, 52), at(152, 60)]).toEqual(["amount", "amount", "amount"]);
  expect([at(60, 56), at(60, 50), at(188, 61)]).toEqual(["line", "line", "line"]);
});
