import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { queries, type Schemas } from "@/api/client";
import { TooltipProvider } from "@/ui";
import { SessionProvider } from "../context";
import { MemoryServer } from "../memory";
import { EditorSession } from "../session";
import type { Workspace } from "../types";
import { markingOf } from "./marking";
import { Passage } from "./passage";
import { SpanText } from "./SpanText";

vi.mock("@/shell/me", () => ({ useMe: () => ({ id: "me" }), useOrg: () => ({ id: "o" }) }));
vi.mock("@/lib/media", () => ({ PHONE: "", useMedia: () => false }));
vi.hoisted(() => vi.stubGlobal("localStorage", { getItem: () => null }));

const named = (id: string) => ({ id, name: id, color: "#2563EB", kinds: ["span"] });

/** An open task with a text and some classes for words. */
function open(text: string, classes = ["person", "place", "film"]): EditorSession {
  vi.stubGlobal("fetch", async () => Response.json({}));
  // jsdom has no layout, and the words only need these to exist.
  Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect ??= () => new DOMRect();
  const task = new MemoryServer().add(
    { id: "p" } as Schemas["ProjectDetail"],
    {
      task: { id: "t", state: "todo", round: 1 },
      project: { id: "p", name: "Names", instructions: "", workflow: {} },
      item: { id: "i", key: "one", modality: "text", content: { text }, metadata: {} },
      response_order: [],
      former_parts: [],
      label_schema: { classes: classes.map(named) },
      work: { id: "a", stage: "annotate", state: "active", version: 0, active_ms: 0 },
      annotations: [],
      others: [],
      comments: [],
    } as unknown as Workspace,
  );
  const session = new EditorSession(task.workspace());
  render(
    <QueryClientProvider client={queries}>
      <TooltipProvider>
        <SessionProvider session={session}>
          <SpanText passage={new Passage(text)} />
        </SessionProvider>
      </TooltipProvider>
    </QueryClientProvider>,
  );
  return session;
}
const bar = () => screen.queryByRole("toolbar", { name: "Class of these words", hidden: true });
/** Drags over some words of the text. */
function select(text: string, start: number, end: number): void {
  const words = screen.getByText(text);
  fireEvent.pointerDown(words, { button: 0, pointerType: "mouse" });
  getSelection()!.setBaseAndExtent(words.firstChild!, start, words.firstChild!, end);
  fireEvent.pointerUp(words, { pointerType: "mouse" });
}

/** Given a text in which nobody chose a class yet, words wait for one, and the next ones get it. */
it("gives words no class that nobody chose", async () => {
  const session = open("Ada met Grace");
  const labels = () => [...session.state.labels.values()].map((l) => l.class_id);
  select("Ada met Grace", 0, 3);
  expect(labels()).toEqual([]);
  fireEvent.click(screen.getByRole("button", { name: /^place/, hidden: true }));
  expect(labels()).toEqual(["place"]);
  expect(bar()).toBeNull();
  select("Ada met Grace", 8, 13);
  expect(labels()).toEqual(["place", "place"]);
  await session.close();
});

/** Given more classes than fit beside the words, it says how many, and C finds one of them. */
it("says how many classes are not in view, and finds them", async () => {
  const session = open(
    "Ada met Grace",
    Array.from({ length: 12 }, (_, i) => `class-${i + 1}`),
  );
  select("Ada met Grace", 0, 3);
  expect(bar()!.textContent).toContain("2 more");
  fireEvent.keyDown(document.body, { key: "c" });
  const field = screen.getByPlaceholderText("Search");
  fireEvent.change(field, { target: { value: "class-12" } });
  fireEvent.keyDown(field, { key: "Enter" });
  expect([...session.state.labels.values()].map((l) => l.class_id)).toEqual(["class-12"]);
  await session.close();
});

/** Given marked words, the classes above them go once one was chosen, with the mouse or a key. */
it("gives the lines below the classes free once a class was chosen", async () => {
  const session = open("Ada met Grace");
  const mark = (start: number, end: number) =>
    act(() => {
      const id = session.add({ class_id: "person", kind: "span", data: { start, end } });
      markingOf(session).setState({ near: "mouse" });
      session.select([id]);
    });
  mark(0, 3);
  fireEvent.click(screen.getByRole("button", { name: /^place/, hidden: true }));
  expect(bar()).toBeNull();
  mark(8, 13);
  expect(bar()).not.toBeNull();
  act(() => session.pickClass("film"));
  expect(bar()).toBeNull();
  expect([...session.state.labels.values()].map((l) => l.class_id)).toEqual(["place", "film"]);
  await session.close();
});
