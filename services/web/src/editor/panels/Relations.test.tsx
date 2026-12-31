import { act, fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { Schemas } from "@/api/client";
import { TooltipProvider } from "@/ui";
import { SessionProvider } from "../context";
import { MemoryServer } from "../memory";
import { EditorSession } from "../session";
import type { Workspace } from "../types";
import { Relations } from "./Relations";

vi.mock("@/lib/media", () => ({ PHONE: "", useMedia: () => false }));

const label = (id: string, rest: object) => ({
  ...{ id, kind: "bbox", class_id: "wheel", data: { x: 0, y: 0, w: 9, h: 9 }, attributes: {} },
  ...{ source: "human", confidence: null, edited: false, ...rest },
});

/** Opens a picture with a wheel, a car and more labels, and shows the relations. */
function open(...more: object[]): EditorSession {
  vi.stubGlobal("localStorage", { getItem: () => null });
  const task = new MemoryServer().add(
    { id: "p" } as Schemas["ProjectDetail"],
    {
      task: { id: "t", state: "todo", round: 1 },
      project: { id: "p", name: "Cars", instructions: "", workflow: {} },
      item: { id: "i", key: "a.jpg", modality: "image", content: null },
      response_order: [],
      label_schema: {
        classes: [
          {
            ...{ id: "wheel", name: "Wheel", color: "#2563EB", kinds: ["bbox"] },
            attributes: [{ id: "size", name: "Size on the tire", type: "text" }],
          },
          { id: "car", name: "Car", color: "#D55E00", kinds: ["bbox"] },
        ],
        relations: [
          { id: "part_of", name: "is part of" },
          { id: "beside", name: "is beside" },
        ],
      },
      work: { id: "a", stage: "annotate", state: "active", version: 0, active_ms: 0 },
      annotations: [label("wheel", {}), label("car", { class_id: "car" }), ...more],
      others: [],
      comments: [],
    } as unknown as Workspace,
  );
  const session = new EditorSession(task.workspace());
  render(
    <TooltipProvider>
      <SessionProvider session={session}>
        <Relations />
      </SessionProvider>
    </TooltipProvider>,
  );
  return session;
}

it("says with a click that a suggested link is right", async () => {
  const link = {
    ...{ kind: "relation", class_id: "part_of", source: "model" },
    data: { source: "wheel", target: "car" },
  };
  const session = open(label("link", link));
  fireEvent.click(screen.getByRole("button", { name: /^Suggested/ }));
  expect(session.state.labels.get("link")?.edited).toBe(true);
  expect(screen.queryByRole("button", { name: /^Suggested/ })).toBeNull();
  await session.close();
});

/** Given a label with its words, as on a receipt, these say which label it is. */
it("names the ends of a relation by what is written about them", async () => {
  const link = { kind: "relation", class_id: "part_of", data: { source: "wheel", target: "car" } };
  const session = open(label("link", link));
  const row = () => screen.getByTitle("Choose another relation").previousSibling?.textContent;
  expect(row()).toBe("Wheel 1Car 1");
  act(() => session.update("wheel", { attributes: { size: "205/55 R16" } }));
  expect(row()).toBe("205/55 R16Car 1");
  await session.close();
});

/** Given the list of relations between two labels, turning them around leaves the caret in it. */
it("goes on typing after a relation was turned around", async () => {
  const session = open();
  act(() => session.store.setState({ asking: { source: "wheel", target: "car" } }));
  const field = await screen.findByRole("combobox");
  expect(document.activeElement).toBe(field);
  const turn = screen.getByRole("button", { name: "The other way round" });
  if (fireEvent.mouseDown(turn)) turn.focus(); // as a browser does
  fireEvent.click(turn);
  expect(document.activeElement).toBe(field);
  await session.close();
});

/** Given a relation that was clicked in the list, Delete is about it until something is selected. */
it("deletes a relation and leaves the labels that it joins", async () => {
  const link = { kind: "relation", class_id: "part_of", data: { source: "wheel", target: "car" } };
  const session = open(label("link", link));
  const remove = () => fireEvent.keyDown(document.body, { key: "Backspace" });
  const row = () => screen.getByRole("button", { name: /Wheel.*Car/ });
  fireEvent.click(row());
  act(() => session.select(["wheel", "car"]));
  remove();
  expect(session.state.labels.size).toBe(3);
  fireEvent.click(row());
  remove();
  expect([...session.state.labels.keys()]).toEqual(["wheel", "car"]);
  expect(session.state.selected.size).toBe(0);
  await session.close();
});
