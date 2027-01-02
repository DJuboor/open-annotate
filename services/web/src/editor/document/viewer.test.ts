import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { Schemas } from "@/api/client";
import { Board } from "../canvas/board";
import type { Bounds, ShapeData } from "../canvas/geometry";
import { MemoryServer } from "../memory";
import { EditorSession } from "../session";
import { withLine, withLineAt } from "../table/grid";
import type { Attribute, Label, Payloads, Workspace } from "../types";
import { describe } from "./About";
import { Pages } from "./pages";
import { turnShape } from "./turn";
import { Viewer } from "./viewer";
import type { Word } from "./words";

/** Pages of 200 x 100 points. */
vi.mock("./pdf", () => {
  const getViewport = ({ scale = 1, rotation = 0 }) =>
    rotation % 180
      ? { width: 100 * scale, height: 200 * scale }
      : { width: 200 * scale, height: 100 * scale };
  const render = () => ({ promise: Promise.resolve(), cancel: () => {} });
  const page = { rotate: 0, getViewport, render, cleanup: () => {} };
  const openPdf = (url: string) => ({
    ready: Promise.resolve({ numPages: Number.parseInt(url, 10), getPage: async () => page }),
    close: () => {},
  });
  return { openPdf, pdfjs: {} };
});

beforeEach(() => {
  const kept = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => kept.set(key, value),
    removeItem: (key: string) => kept.delete(key),
  });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {} }));
  vi.stubGlobal("Path2D", class { moveTo() {} lineTo() {} closePath() {} }); // biome-ignore format: a stand-in
  const nothing = new Proxy({}, { get: () => () => true, set: () => true });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(nothing as never);
});

const word = (text: string, x0: number, y0: number, x1: number, y1: number): Word => ({
  ...{ text, box: { x0, y0, x1, y1 }, joined: false, turn: 0 },
});
const field = (id: string): Attribute => ({ id, name: id, type: "text" });
const label = (id: string, class_id: string, { x0, y0, x1, y1 }: Bounds, attributes = {}) => ({
  ...{ id, class_id, kind: "bbox", attributes, source: "human", edited: false },
  data: { x: x0, y: y0, w: x1 - x0, h: y1 - y0, page: 0 },
});

/** The page says "Acme Inc." above "90 days.". */
const COMPANY = { x0: 10, y0: 10, x1: 70, y1: 20 };
const PERIOD = { x0: 10, y0: 40, x1: 60, y1: 50 };
async function open(annotations: object[] = [], count = 1) {
  const of = (id: string, ...attributes: Attribute[]) => ({
    ...{ id, name: id, color: "#D55E00", kinds: ["bbox"], attributes },
  });
  const task = new MemoryServer().add(
    { id: "p" } as Schemas["ProjectDetail"],
    {
      task: { id: "t", state: "todo", round: 1 },
      project: { id: "p", name: "Papers", instructions: "", workflow: {} },
      item: { id: "i", key: "a.pdf", modality: "document", content: null },
      response_order: [],
      label_schema: {
        classes: [
          of("supplier", field("Written_as")),
          of("period", field("remark"), field("text")),
          of("title"),
          { ...of("table"), kinds: ["table"] },
        ],
      },
      work: { id: "a", stage: "annotate", state: "active", version: 0, active_ms: 0 },
      annotations,
      others: [],
      comments: [],
    } as unknown as Workspace,
  );
  const session = new EditorSession(task.workspace());
  const board = new Board(session, document.createElement("div"));
  const words = [
    word("Acme", 10, 10, 40, 20),
    word("Inc.", 45, 10, 70, 20),
    word("90", 10, 40, 25, 50),
    word("days.", 30, 40, 60, 50),
  ];
  const reader = Pages.prototype as unknown as { findWords: () => Promise<Word[]> };
  vi.spyOn(reader, "findWords").mockResolvedValue(words);
  const pages = await Pages.open(`${count}.pdf`, [200, 100], count).pages;
  await pages.wordsOf(0);
  const viewer = new Viewer(board, pages);
  onTestFinished(() => {
    viewer.destroy();
    pages.close();
  });
  const draw = (classId: string, { x0, y0, x1, y1 }: Bounds) => {
    session.store.setState({ activeClass: classId });
    board.create("bbox", { x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
  };
  const all = () => [...session.state.labels.values()] as Label[];
  const { classes } = session.state.workspace.label_schema;
  const says = () =>
    all().map((l) =>
      describe(
        viewer,
        l,
        classes!.find((c) => c.id === l.class_id),
      ),
    );
  return { session, board, viewer, draw, all, says };
}

/**
 * Given classes whose field for text is called something else, or that have a second one, what is
 * drawn has the words of the page in the right field, as a value and not as a part of a sentence.
 */
it("fills the words in the box into the field of the class for them", async () => {
  const { draw, all, says } = await open();
  draw("supplier", COMPANY);
  draw("period", PERIOD);
  draw("title", COMPANY);
  expect(all().map((l) => l.attributes)).toEqual([
    { Written_as: "Acme Inc." },
    { text: "90 days" },
    {},
  ]);
  expect(says()).toEqual(["Acme Inc.", "90 days", "Acme Inc."]);
});

/** Given labels without a value and one that was corrected, the list shows what is stored. */
it("lists what is stored, and says when that is nothing", async () => {
  const { says, viewer } = await open([
    label("a", "supplier", COMPANY),
    label("b", "supplier", COMPANY, { Written_as: "Acme" }),
    label("c", "title", COMPANY),
    label("d", "period", { x0: 100, y0: 60, x1: 150, y1: 90 }),
  ]);
  expect(says()).toEqual(["No text", "Acme", "Acme Inc.", "No text"]);
  // There is something to fill in only where the page has words and nobody wrote others.
  expect(viewer.withoutText().map(({ label, filled }) => [label.id, filled().attributes])).toEqual([
    ["a", { Written_as: "Acme Inc." }],
  ]);
});

/**
 * Given two tables of one cell, drawn before the words of a scan were found, the empty one gets its
 * rows and texts from them, and the one in which somebody wrote stays. So it is in a new box too.
 */
it("fills in tables that were drawn before the words of the page were there", async () => {
  const table = (id: string, text: string | null) => ({
    ...label(id, "table", { x0: 5, y0: 5, x1: 90, y1: 55 }),
    kind: "table",
    data: { x: 5, y: 5, w: 85, h: 50, r: 0, page: 0, cells: [{ row: 0, column: 0, text }] },
  });
  const { viewer, board, all } = await open([table("a", null), table("b", "Ours")]);
  const textsOf = (l: Label) => (l.data as Payloads["table"]).cells.map((c) => c.text);
  const [found, ...others] = viewer.withoutText();
  expect([found!.label.id, others]).toEqual(["a", []]);
  expect(textsOf(found!.filled())).toEqual(["Acme Inc.", "90 days."]);
  const [a, b] = ["a", "b"].map((id) => ({ ...board.shape(id)!.data, h: 48 }) as ShapeData);
  board.apply(new Map([["a", a!], ["b", b!]])); // biome-ignore format: two tables
  expect(all().map(textsOf)).toEqual([["Acme Inc.", "90 days."], ["Ours"]]);
});

/**
 * Given two labels that are selected together on two pages, as both ends of what a review asks
 * about, going to the page of one of them keeps them, and going on to where neither is does not.
 */
it("keeps what is selected as long as a part of it is on the page", async () => {
  const far = label("b", "title", PERIOD);
  const { session, viewer } = await open(
    [label("a", "title", COMPANY), { ...far, data: { ...far.data, page: 1 } }],
    2,
  );
  session.select(["a", "b"]);
  viewer.goTo(1);
  expect([...session.state.selected]).toEqual(["a", "b"]);
  session.select(["b"]);
  viewer.goTo(0);
  expect([...session.state.selected]).toEqual([]);
});

/**
 * Given a page that was turned by a quarter, its words and its labels lie on it as people see it,
 * and what is drawn or moved there is stored where it is on the page of the file. The browser
 * remembers the turn, and turning on brings the page back to how it was.
 */
it("turns a page, and stores labels as if nobody had", async () => {
  const { viewer, board, draw, all } = await open([
    label("a", "supplier", COMPANY, { Written_as: "Acme Inc." }),
  ]);
  viewer.turn();
  expect(viewer.words![0]!.box).toEqual({ x0: 80, y0: 10, x1: 90, y1: 40 });
  expect(board.shape("a")!.data).toMatchObject({ x: 80, y: 10, w: 10, h: 60 });
  draw("period", { x0: 50, y0: 10, x1: 60, y1: 60 });
  expect(all()[1]).toMatchObject({
    data: { x: 10, y: 40, w: 50, h: 10, page: 0 },
    attributes: { text: "90 days" },
  });
  board.session.select(["a"]);
  board.nudge(-30, 0); // on the screen to the left, over the other words
  expect(all()[0]).toMatchObject({
    data: { x: 10, y: 40, w: 60, h: 10 },
    attributes: { Written_as: "90 days" },
  });

  expect((await open()).viewer.pages.sizes).toEqual([[100, 200]]);
  for (const _ of [1, 2, 3]) viewer.turn();
  expect(board.shape("a")!.data).toBe(all()[0]!.data);
  expect((await open()).viewer.pages.sizes).toEqual([[200, 100]]);
});

/** Given a box that was turned by itself, and an outline, they come back as they were. */
it("turns every kind of shape there and back", () => {
  const size = [200, 100] as const;
  const box = { x: 20, y: 30, w: 40, h: 10, r: 15, page: 0 };
  const line = { points: [[10, 20.5], [30, 40]], page: 0 } as ShapeData; // biome-ignore format: two points
  expect(turnShape(box, size, 1)).toEqual({ x: 45, y: 35, w: 40, h: 10, r: 105, page: 0 });
  expect(turnShape(line, size, 1)).toEqual({ points: [[79.5, 10], [60, 30]], page: 0 }); // biome-ignore format: two points
  for (const shape of [box, line, { rings: [[[1, 2], [3, 4], [5, 7]]], page: 0 } as ShapeData]) // biome-ignore format: a small one
    expect(turnShape(turnShape(shape, size, 1), [100, 200], 3)).toEqual(shape);
});

/**
 * Given a page that was turned, a box around its words becomes a table that says them, stored where
 * it is on the page of the file. A cell follows its line until somebody types another text.
 */
it("fills tables with the words of the page, until somebody types", async () => {
  const { viewer, board, session, all } = await open();
  viewer.turn();
  session.pickClass("table");
  board.create("table", viewer.tableIn({ x: 45, y: 5, w: 50, h: 70 }));
  const now = () => all()[0]!.data as Payloads["table"];
  const said = () => now().cells.map((c) => c.text);
  expect(now()).toMatchObject({ x: 8, y: 8, w: 64, h: 44, r: 0, page: 0 });
  expect(said()).toEqual(["Acme Inc.", "90 days."]);

  const { id, data } = board.shape(all()[0]!.id)!;
  const table = data as Payloads["table"];
  board.apply(new Map([[id, withLine(table, "column", 35)]]));
  expect(said()).toEqual(["Acme", "Inc.", "90", "days."]);
  session.update(id, { data: { ...now(), cells: now().cells.with(1, { ...now().cells[1]!, text: "AG" }) } }); // biome-ignore format: one cell
  const wider = board.shape(id)!.data as Payloads["table"];
  board.apply(new Map([[id, withLineAt(wider, "column", 0, 5)]]));
  expect(said()).toEqual([null, "AG", null, "90 days."]);
});
