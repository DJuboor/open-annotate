import { act, fireEvent, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { expect, it, vi } from "vitest";
import type { Schemas } from "@/api/client";
import { SessionProvider } from "../context";
import { MemoryServer } from "../memory";
import { EditorSession } from "../session";
import type { Label, Workspace } from "../types";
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

it("says with Enter that a suggestion is right, and goes on until none is left", async () => {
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
      annotations: [box("one", "model"), box("mine", "human"), box("two", "model")],
      others: [],
      comments: [],
    } as unknown as Workspace,
  );
  const session = new EditorSession(task.workspace());
  const show = vi.fn();
  const { result } = renderHook(() => useRight((label: Label) => show(label.id)), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <SessionProvider session={session}>{children}</SessionProvider>
    ),
  });
  const left = () =>
    [...session.state.labels.values()].filter((l) => l.source === "model" && !l.edited);
  const enter = () => act(() => fireEvent.keyDown(document.body, { key: "Enter", code: "Enter" }));

  act(() => session.select(["mine"]));
  expect(result.current).toBeUndefined();
  act(() => session.select(["two"]));
  enter();
  expect(show).toHaveBeenLastCalledWith("one");
  expect([...session.state.selected]).toEqual(["one"]);
  enter();
  expect(left()).toEqual([]);
  expect(session.state.selected.size).toBe(0);
  await session.close();
});
