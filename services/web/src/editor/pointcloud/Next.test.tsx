import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { createStore } from "zustand/vanilla";
import { queries, type Schemas } from "@/api/client";
import { TooltipProvider } from "@/ui";
import { SessionProvider } from "../context";
import { MemoryServer } from "../memory";
import { EditorSession } from "../session";
import type { Workspace } from "../types";
import { ScanNext } from "./Next";
import { car } from "./testing";
import type { Viewer } from "./viewer";

/** Given a scan with one box, the bar below it has what can be done with the box once selected. */
it("fits, turns and measures the selected box in the bar", () => {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: () => {} }));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  const { center, size, rotation } = car(10, 0, 90);
  const task = new MemoryServer().add(
    { id: "p" } as Schemas["ProjectDetail"],
    {
      task: { id: "t", state: "todo", round: 1 },
      project: { id: "p", name: "Street", instructions: "", workflow: {} },
      item: { id: "i", key: "a.laz", modality: "pointcloud", content: null },
      label_schema: { classes: [{ id: "car", name: "Car", color: "#2563EB", kinds: ["cuboid"] }] },
      work: { id: "w", stage: "annotate", state: "active", version: 0, active_ms: 0 },
      annotations: [
        {
          ...{ id: "one", class_id: "car", kind: "cuboid", attributes: {}, source: "human" },
          data: { center, size, rotation },
        },
      ],
      former_parts: [],
      others: [],
      comments: [],
    } as unknown as Workspace,
  );
  const session = new EditorSession(task.workspace());
  const viewer = {
    ...{ session, player: null, canFollow: false, cloud: { offset: [0, 0, 0] } },
    store: createStore(() => ({ hint: "Click an object", drawing: false, following: null })),
    ...{ boxOf: () => car(10, 0, 90), farOf: () => 10, pointsIn: () => 0 },
    ...{ fit: vi.fn(), flip: vi.fn() },
  };
  render(
    <QueryClientProvider client={queries}>
      <TooltipProvider>
        <SessionProvider session={session}>
          <ScanNext viewer={viewer as unknown as Viewer} finder={null} />
        </SessionProvider>
      </TooltipProvider>
    </QueryClientProvider>,
  );
  screen.getByText("Click an object");
  act(() => session.select(["one"]));
  fireEvent.click(screen.getByRole("button", { name: /^Fit to the points/ }));
  fireEvent.click(screen.getByRole("button", { name: /^Swap front and back/ }));
  expect([viewer.fit, viewer.flip].map((f) => f.mock.calls.length)).toEqual([1, 1]);
  const exact = screen.getByRole("button", { name: "Size and position" });
  expect(exact.textContent).toContain("4.5 × 1.8 × 1.5 m");
  expect(exact.textContent).toContain("no points");
  fireEvent.click(exact);
  expect((screen.getByLabelText("X, m") as HTMLInputElement).value).toBe("10.00");
});
