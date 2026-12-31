import { act, fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { Schemas } from "@/api/client";
import { TooltipProvider } from "@/ui";
import { Board } from "../canvas/board";
import type { StageEvent } from "../canvas/stage";
import { RestTool } from "../canvas/tools/rest";
import type { Candidate, Wanted } from "../canvas/tools/smart/finder";
import { SessionProvider } from "../context";
import { MemoryServer } from "../memory";
import { EditorSession } from "../session";
import type { Workspace } from "../types";
import { RestCard } from "./FindRest";

vi.hoisted(() => vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} }));
vi.mock("@/lib/media", () => ({ PHONE: "", useMedia: () => false }));

const box = (x: number) => ({ x, y: 10, w: 20, h: 20 });
const candidate = (x: number, score: number): Candidate => ({
  box: { x0: x, y0: 10, x1: x + 20, y1: 30 },
  score,
  form: { kind: "bbox", data: box(x) },
});

/** An open picture with one car, on which a model finds three more: two that are surely alike. */
async function start() {
  vi.stubGlobal("Path2D", class { rect() {} moveTo() {} lineTo() {} closePath() {} }); // biome-ignore format: a stand-in
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {} }));
  const nothing = new Proxy({}, { get: () => () => true, set: () => true });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(nothing as never);
  const task = new MemoryServer().add(
    { id: "p" } as Schemas["ProjectDetail"],
    {
      task: { id: "t", state: "todo", round: 1 },
      project: { id: "p", name: "Cars", instructions: "", workflow: {} },
      item: { id: "i", key: "a.jpg", modality: "image", content: null },
      response_order: [],
      label_schema: {
        classes: [
          { id: "sign", name: "Sign", color: "#0072B2", kinds: ["polygon"] },
          { id: "car", name: "Car", color: "#D55E00", kinds: ["bbox"] },
        ],
      },
      work: { id: "a", stage: "annotate", state: "active", version: 0, active_ms: 0 },
      annotations: [],
      others: [],
      comments: [],
    } as unknown as Workspace,
  );
  const session = new EditorSession(task.workspace());
  const board = new Board(session, document.createElement("div"));
  const id = session.add({ kind: "bbox", class_id: "car", data: box(10) });
  session.select([id]);
  const asked: Wanted[] = [];
  const tool = new RestTool(board);
  Object.assign(tool, {
    look: () => ({ key: "i", width: 400, height: 100 }),
    finder: {
      async *find(_: unknown, wanted: Wanted) {
        asked.push(wanted);
        yield [candidate(50, 0.9), candidate(100, 0.7), candidate(150, 0.3)];
      },
    },
  });
  board.addTool("rest", tool);
  render(
    <TooltipProvider>
      <SessionProvider session={session}>
        <RestCard board={board} tool={tool} />
      </SessionProvider>
    </TooltipProvider>,
  );
  await act(() => tool.start());
  const click = (x: number) =>
    act(() => {
      const event = { point: [x, 20], screen: [x, 20] } as unknown as StageEvent;
      tool.down(event);
      tool.up(event);
    });
  const places = () => [...session.state.labels.values()].map((l) => (l.data as { x: number }).x);
  return { session, board, tool, asked, click, places };
}

it("shows what is surely alike, more with the slider, and keeps it in one step", async () => {
  const { session, board, asked, click, places } = await start();
  expect(asked).toMatchObject([{ name: "Car", kind: "bbox", examples: [{ data: box(10) }] }]);
  expect(places()).toEqual([10]); // nothing is a label yet
  screen.getByRole("button", { name: "Keep 2" });
  fireEvent.keyDown(screen.getByRole("slider"), { key: "ArrowRight" });
  screen.getByRole("button", { name: "Keep 3" });
  click(60);
  fireEvent.click(screen.getByRole("button", { name: "Keep 2" }));
  expect(places()).toEqual([10, 100, 150]);
  expect([...session.state.labels.values()][1]).toMatchObject({ source: "model", edited: true });
  expect(board.state.tool).toBe("box"); // the one before drew signs
  expect(session.state.activeClass).toBe("car");
  session.undo();
  expect(places()).toEqual([10]);
  await session.close();
});

it("leaves what nobody confirmed as suggestions when somebody goes on drawing", async () => {
  const { session, board, places } = await start();
  act(() => board.pickTool("box"));
  expect(board.state.tool).toBe("box");
  expect(places()).toEqual([10, 50, 100]);
  expect([...session.state.labels.values()][1]).toMatchObject({ edited: false });
  await session.close();
});

it("waits for what Enter asked to keep before the task is submitted, and says when it fails", async () => {
  const { session, board, tool, places } = await start();
  const search = async (find: (submitted: Promise<void>) => AsyncGenerator<Candidate[]>) => {
    act(() => board.escape());
    let submit = () => {};
    const submitted = new Promise<void>((done) => {
      submit = done;
    });
    Object.assign(tool, { finder: { find: () => find(submitted) } });
    void tool.start();
    await screen.findByText("Looking for more Car");
    act(() => board.press("finish"));
    screen.getByText("Looking for more Car. What it finds is kept");
    const problems = act(() => session.beforeSubmit!());
    setTimeout(submit); // by then it waits for the search
    return problems;
  };
  const lost = await search(async function* (submitted) {
    await submitted;
    yield [];
    throw new Error("The model is gone");
  });
  expect(lost).toMatchObject([{ message: expect.stringMatching(/^Not submitted\. The model/) }]);
  expect(places()).toEqual([10]);
  const kept = await search(async function* (submitted) {
    await submitted;
    yield [candidate(50, 0.9)];
  });
  expect(kept).toBeUndefined();
  expect(places()).toEqual([10, 50]);
  await session.close();
});

it("forgets everything with Escape, and takes back a click before that", async () => {
  const { session, board, click, places } = await start();
  click(60);
  screen.getByRole("button", { name: "Keep 1" });
  act(() => void board.back());
  screen.getByRole("button", { name: "Keep 2" });
  act(() => board.escape());
  expect(screen.queryByRole("group", { name: "Find the rest" })).toBeNull();
  expect(places()).toEqual([10]);
  await session.close();
});
