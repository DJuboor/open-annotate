import { act, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { Schemas } from "@/api/client";
import { TooltipProvider } from "@/ui";
import { SessionProvider } from "../context";
import { MemoryServer } from "../memory";
import { EditorSession } from "../session";
import type { Workspace } from "../types";
import { Instructions } from "./Instructions";

/** Given a window lower than 500 pixels, new instructions open as a sheet, and else beside the work. */
it.each([
  [410, "dialog"],
  [820, "region"],
])("opens new instructions in a window of %i pixels as a %s", async (height, role) => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("max-height") && height < 500,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
  const project = { id: "p", name: "Cars", instructions: "Outline every car.", workflow: {} };
  const task = new MemoryServer().add(
    { id: "p" } as Schemas["ProjectDetail"],
    {
      task: { id: "t", state: "todo", round: 1 },
      project,
      item: { id: "i", key: "a.jpg", modality: "image", content: null },
      label_schema: {},
      work: { id: "a", stage: "annotate", state: "active", version: 0, active_ms: 0 },
      annotations: [],
      others: [],
      comments: [],
    } as unknown as Workspace,
  );
  const session = new EditorSession(task.workspace());
  render(
    <TooltipProvider>
      <SessionProvider session={session}>
        <Instructions over />
      </SessionProvider>
    </TooltipProvider>,
  );
  expect(await screen.findByRole(role, { name: "Instructions" })).toBeTruthy();
  await act(() => session.close());
  vi.unstubAllGlobals();
});
