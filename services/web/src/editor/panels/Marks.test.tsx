import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { queries, type Schemas } from "@/api/client";
import { bringIntoSight } from "@/lib/scroll";
import { TooltipProvider } from "@/ui";
import { SessionProvider } from "../context";
import { MemoryServer } from "../memory";
import { Review } from "../review/review";
import type { Dispute } from "../review/versions";
import { EditorSession } from "../session";
import type { Workspace } from "../types";
import { Marks } from "./Marks";

vi.mock("@/lib/scroll", () => ({ bringIntoSight: vi.fn() }));
vi.mock("@/lib/media", () => ({ PHONE: "", useMedia: () => false }));

beforeEach(() => {
  const kept = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => kept.set(key, value),
  });
});

const NAMES = ["bench", "bird", "bowl", "cake", "cat", "chair", "clock", "cup", "dog", "fork"];

/** Opens a task of a project with twelve classes, perhaps with what people said differently. */
function open(id: string, project: string, listed = true, disputes?: Dispute[]) {
  const task = new MemoryServer().add(
    { id: project } as Schemas["ProjectDetail"],
    {
      task: { id, state: "todo", round: 1 },
      project: { id: project, name: "Rooms", instructions: "", workflow: {} },
      item: { id: `i-${id}`, key: "a.jpg", modality: "image", content: null },
      label_schema: {
        classes: [...NAMES, "couch", "tv"].map((name) => ({
          ...{ id: name, name, color: "#2563EB", kinds: ["bbox"] },
        })),
      },
      work: { id: `a-${id}`, stage: "annotate", state: "active", version: 0, active_ms: 0 },
      annotations: [],
      others: [],
      comments: [],
    } as unknown as Workspace,
  );
  const session = new EditorSession(task.workspace());
  if (disputes) session.review = new Review(session, disputes);
  const page = render(
    <QueryClientProvider client={queries}>
      <TooltipProvider>
        <SessionProvider session={session}>
          <Marks listed={listed} describe={(label) => label.attributes.words as string} />
        </SessionProvider>
      </TooltipProvider>
    </QueryClientProvider>,
  );
  const leave = async () => {
    page.unmount();
    await session.close();
  };
  return { session, leave };
}

/** Given a class called couch, somebody who types sofa finds it, reads why, and sees it chosen. */
it("finds a class by another word for the same thing", async () => {
  const { session, leave } = open("1", "words");
  expect(screen.queryByRole("searchbox")).toBeNull(); // twelve classes are all in sight
  for (const _ of ["at first", "and when it is chosen already"]) {
    fireEvent.keyDown(document.body, { key: "c", code: "KeyC" });
    const field = screen.getByRole("searchbox");
    fireEvent.change(field, { target: { value: "sofa" } });
    expect(screen.getByRole("region").textContent).toContain("couchAlso called sofa");
    vi.mocked(bringIntoSight).mockClear();
    fireEvent.keyDown(field, { key: "Enter" });
    expect(session.state.activeClass).toBe("couch");
    const row = screen.getByRole("button", { name: /^couch/ }).closest("li");
    expect(vi.mocked(bringIntoSight).mock.lastCall).toEqual([row]);
  }
  await leave();
});

/** Given a class without a digit that got a label, it has one from then on, also in the next task. */
it("keeps the digit of a class that was used for the next task", async () => {
  const first = open("1", "digits");
  const press = (key: string) => fireEvent.keyDown(document.body, { key, code: `Digit${key}` });
  press("1");
  expect(first.session.state.activeClass).toBe("bench");
  first.session.add({ class_id: "tv", kind: "bbox", data: { x: 0, y: 0, w: 9, h: 9 } });
  await first.leave();
  const second = open("2", "digits");
  press("1");
  expect(second.session.state.activeClass).toBe("tv");
  await second.leave();
});

/** Given labels of two classes, each is behind the number of its class, and words are in sight and lead to it. */
it("shows the labels of a class behind its number, and words without a click", async () => {
  // jsdom lays nothing out, and rows are made only where there is room for them.
  vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(400);
  const { session, leave } = open("1", "rows");
  const mark = (class_id: string, words?: string) =>
    act(() => {
      const id = session.add({ class_id, kind: "bbox", data: { x: 0, y: 0, w: 9, h: 9 } });
      if (words) session.update(id, { attributes: { words } });
    });
  mark("cat");
  mark("cat");
  expect(screen.queryByRole("button", { name: "cat 1" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "2 labels of cat" }));
  fireEvent.click(screen.getByRole("button", { name: "cat 1" }));
  expect(session.state.selected.size).toBe(1);
  mark("dog", "Rex");
  expect(screen.getByRole("button", { name: /^dog/ }).textContent).toContain("Rex");
  act(() => session.select([]));
  fireEvent.click(screen.getByText("Rex"));
  expect([...session.state.selected].map((id) => session.state.labels.get(id)!.class_id)).toEqual([
    "dog",
  ]);
  mark("dog", "Bella");
  expect(screen.getByRole("list", { name: "Labels of dog" }).textContent).toBe("RexBella");
  await leave();
});

/** Given work that lists its labels itself, a class says how many it has and does not unfold. */
it("only counts the labels of a class where the work lists them", async () => {
  const { session, leave } = open("1", "counts", false);
  const data = { x: 0, y: 0, w: 9, h: 9 };
  act(() => {
    session.add({ class_id: "bird", kind: "bbox", data, attributes: { words: "a wren" } });
    session.add({ class_id: "bird", kind: "bbox", data, attributes: { words: "an owl" } });
  });
  const row = screen.getByRole("button", { name: /^bird/ }).closest("li")!;
  expect(row.textContent).toMatch(/2$/);
  expect(row.querySelector("[aria-expanded]")).toBeNull();
  expect(screen.queryByText("a wren")).toBeNull();
  await leave();
});

/** Given a thing that the reviewer has no label of, its class is marked and not the next to draw. */
it("marks the class of what a review asks about", async () => {
  const said = [{ by: ["a"], value: "cup" }, { by: ["b"], value: null }]; // biome-ignore format: one line
  const cup = {
    id: "cup",
    about: "there",
    class_id: "cup",
    said,
    labels: {},
    joins: [],
    links: [],
  };
  const { session, leave } = open("1", "asked", true, [cup as unknown as Dispute]);
  const marked = () => screen.getByRole("button", { pressed: true }).textContent;
  expect(marked()).toContain("bench");
  act(() => session.review!.go("cup"));
  expect(marked()).toContain("cup");
  await leave();
});
