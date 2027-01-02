import { act, fireEvent, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { expect, it, vi } from "vitest";
import type { Schemas } from "@/api/client";
import { SessionProvider } from "../context";
import { MemoryServer } from "../memory";
import { EditorSession } from "../session";
import type { Label, Labels, Workspace } from "../types";
import { useRight } from "./right";

const box = (id: string, source: string) => ({
  id,
  kind: "bbox",
  class_id: "car",
  data: { x: 0, y: 0, w: 9, h: 9 },
  attributes: {},
  source,
  confidence: null,
  edited: false,
});

function opened(annotations: object[], inOrder?: (labels: Labels) => Iterable<Label>) {
  const task = new MemoryServer().add(
    { id: "p" } as Schemas["ProjectDetail"],
    {
      task: { id: "t", state: "todo", round: 1 },
      project: { id: "p", name: "Cars", instructions: "", workflow: {} },
      item: { id: "i", key: "a.jpg", modality: "image", content: null },
      response_order: [],
      label_schema: {
        classes: [{ id: "car", name: "Car", color: "#2563EB", kinds: ["bbox"] }],
      },
      work: { id: "a", stage: "annotate", state: "active", version: 0, active_ms: 0 },
      annotations,
      others: [],
      comments: [],
    } as unknown as Workspace,
  );
  const session = new EditorSession(task.workspace());
  const show = vi.fn();
  const { result } = renderHook(() => useRight((label) => show(label?.id), undefined, inOrder), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <SessionProvider session={session}>{children}</SessionProvider>
    ),
  });
  const left = () =>
    [...session.state.labels.values()].filter((l) => l.source === "model" && !l.edited);
  const enter = () => act(() => fireEvent.keyDown(document.body, { key: "Enter", code: "Enter" }));
  return { session, show, result, left, enter };
}

it("says with Enter that a suggestion is right, and goes on until none is left", async () => {
  const { session, show, result, left, enter } = opened([
    box("one", "model"),
    box("mine", "human"),
    box("two", "model"),
  ]);
  act(() => session.select(["mine"]));
  expect(result.current.onRight).toBeUndefined();
  act(() => session.select(["two"]));
  enter();
  expect(show).toHaveBeenLastCalledWith("one");
  expect([...session.state.selected]).toEqual(["one"]);
  enter();
  expect(left()).toEqual([]);
  expect(session.state.selected.size).toBe(0);
  await session.close();
});

it("goes to the next one when a suggestion is deleted, and to the first one with Enter", async () => {
  const { session, show, left, enter } = opened([
    box("one", "model"),
    box("two", "model"),
    box("mine", "human"),
    box("three", "model"),
  ]);
  const selected = () => [...session.state.selected];
  enter();
  expect(selected()).toEqual(["one"]);
  enter();
  act(() => session.remove(["two"]));
  expect(selected()).toEqual(["three"]);
  expect(show).toHaveBeenLastCalledWith("three");
  act(() => session.undo()); // brings it back, and goes nowhere
  expect(left().map((l) => l.id)).toEqual(["two", "three"]);
  act(() => session.select(["mine"]));
  act(() => session.remove(["mine"]));
  expect(selected()).toEqual([]);
  await session.close();
});

it("leads a reviewer through what one person marked, and leaves it as it is", async () => {
  const { session, show, result, enter } = opened([
    box("one", "human"),
    box("two", "human"),
    box("three", "human"),
  ]);
  expect(result.current.onCheck).toBeUndefined();
  act(() => session.lookThrough());
  const labels = session.state.labels;
  enter();
  enter();
  expect([...session.state.selected]).toEqual(["two"]);
  act(() => session.remove(["two"]));
  expect([...session.state.selected]).toEqual(["three"]);
  enter();
  expect(show).toHaveBeenLastCalledWith(undefined); // everything again
  expect(result.current.onCheck).toBeUndefined();
  expect([...session.state.labels.values()]).toEqual([labels.get("one"), labels.get("three")]);
  await session.close();
});

it("goes through the blocks of a page as they are read, and not as they were found", async () => {
  const found = [box("last", "model"), box("first", "model"), box("second", "model")];
  const read = ["first", "second", "last"];
  const { session, show, enter } = opened(found, (labels) => read.map((id) => labels.get(id)!));
  for (let pressed = 0; pressed < 3; pressed++) enter();
  expect(show.mock.calls.flat()).toEqual(read);
  await session.close();
});
