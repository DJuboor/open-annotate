import { act, cleanup, fireEvent, render } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { Schemas } from "@/api/client";
import { TooltipProvider } from "@/ui";
import { SessionProvider } from "../context";
import { MemoryServer } from "../memory";
import { Selected } from "../panels/Selected";
import { EditorSession } from "../session";
import type { Label, Workspace } from "../types";
import type { Board } from "./board";
import { OneByOne, useOneByOne } from "./OneByOne";

vi.mock("../Frame", () => ({ useSmall: () => false }));
vi.hoisted(() => vi.stubGlobal("CSS", { escape: (text: string) => text })); // jsdom has none

const line = (id: string) => ({
  ...{ id, kind: "bbox", class_id: "line", data: { x: 0, y: 0, w: 9, h: 9 }, attributes: {} },
  ...{ source: "human", confidence: null, edited: false },
});

afterEach(cleanup);

/** A receipt with the lines that are marked on it, each of which needs its text. */
function open(annotations: object[], shown: (board: Board) => ReactNode) {
  const attributes = [
    { id: "text", name: "Text", type: "text", required: true },
    { id: "is_name", name: "Is a name", type: "boolean" },
  ];
  const task = new MemoryServer().add(
    { id: "p" } as Schemas["ProjectDetail"],
    {
      task: { id: "t", state: "todo", round: 1 },
      project: { id: "p", name: "Receipts", instructions: "", workflow: {} },
      item: { id: "i", key: "a.jpg", modality: "image", content: null },
      response_order: [],
      former_parts: [],
      label_schema: {
        classes: [{ id: "line", name: "Line", color: "#2563EB", kinds: ["bbox"], attributes }],
      },
      work: { id: "a", stage: "annotate", state: "active", version: 0, active_ms: 0 },
      annotations,
      others: [],
      comments: [],
    } as unknown as Workspace,
  );
  const session = new EditorSession(task.workspace());
  const board = {
    shape: () => true,
    study: (id: string) => session.select([id]),
    pickTool() {},
    isDone: (id: string) => session.isDone(id),
    state: { tool: "select" },
    store: { subscribe: () => () => {} },
    stage: { setDim() {} },
  } as unknown as Board;
  const page = render(
    <SessionProvider session={session}>
      <TooltipProvider>{shown(board)}</TooltipProvider>
    </SessionProvider>,
  );
  return { session, page };
}

/** What an editor shows about the selected label while nobody goes through them. */
function Drawn({ board }: { board: Board }) {
  useOneByOne(board);
  return <Selected keys="alt" />;
}

/** Given a line that somebody has just drawn, its text is typed without a click. */
it("writes what a label needs right after it was drawn, and not when it was clicked", async () => {
  const { session, page } = open([line("one")], (board) => <Drawn board={board} />);
  act(() => session.select(["one"]));
  expect(document.activeElement).toBe(document.body);
  act(() => {
    session.setDrawing(true);
    const { class_id, kind, data } = line("two");
    session.select([session.add({ class_id, kind: kind as "bbox", data })]);
  });
  expect(document.activeElement).toBe(page.getByRole("textbox", { name: "Text" }));
  await session.close();
});

it("writes into the label on the screen, also after a yes or no was answered before it", async () => {
  const { session, page } = open([line("one"), line("two"), line("three")], (board) => (
    <OneByOne board={board} />
  ));
  const type = (value: string) => {
    expect(document.activeElement).toBe(page.getByRole("textbox"));
    fireEvent.change(document.activeElement!, { target: { value } });
  };
  const press = (key: string, more = {}) =>
    act(() => void fireEvent.keyDown(document.activeElement!, { key, ...more }));
  const said = () => [...session.state.labels.values()].map((l) => l.attributes);

  type("TOTAL");
  const flag = page.getByRole("button", { name: /Is a name/ });
  act(() => flag.focus());
  fireEvent.click(flag);
  press("Tab");
  type("80,580");
  press("2", { code: "Digit2", altKey: true });
  press("Enter");
  type("CASH");
  expect(said()).toEqual([
    { text: "TOTAL", is_name: true },
    { text: "80,580", is_name: true },
    { text: "CASH" },
  ]);
  await session.close();
});

/** Given a document, its labels are gone through in the order of the editor, also on other pages. */
it("goes through labels that are not on the board yet, in the order that an editor gives", async () => {
  const { session, page } = open([line("one"), line("two")], (board) => (
    <OneByOne
      board={{ ...board, shape: () => undefined } as unknown as Board}
      order={[line("two"), line("one")] as Label[]}
      onShow={(id) => board.study(id, 0)}
      above={(label) => <p>The page says {label.id}</p>}
    />
  ));
  expect([...session.state.selected]).toEqual(["two"]);
  page.getByText("The page says two");
  act(() => void fireEvent.keyDown(document.activeElement!, { key: "Tab" }));
  expect([...session.state.selected]).toEqual(["one"]);
  await session.close();
});
