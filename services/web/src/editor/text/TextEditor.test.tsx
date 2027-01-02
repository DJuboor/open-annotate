import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { expect, it, vi } from "vitest";
import { queries, type Schemas } from "@/api/client";
import { TooltipProvider } from "@/ui";
import { SessionProvider } from "../context";
import { type EditorActions, EditorActionsProvider } from "../Frame";
import { MemoryServer } from "../memory";
import { EditorSession } from "../session";
import type { Workspace } from "../types";
import TextEditor from "./TextEditor";

vi.mock("@/shell/me", () => ({ useMe: () => ({ id: "me" }), useOrg: () => ({ id: "o" }) }));
vi.mock("@/lib/media", () => ({ PHONE: "", useMedia: () => false }));

/** Given two names that a model found, the bar leads from one to the next as they stand in the text. */
it("checks suggestions in the bar, and the next one comes as soon as one is right or gone", async () => {
  // jsdom has no layout, and the words only need these to exist.
  Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect ??= () => new DOMRect();
  const found = (id: string, start: number, end: number) => ({
    ...{ id, class_id: "person", kind: "span", data: { start, end } },
    ...{ attributes: {}, source: "model", confidence: 0.9, edited: false },
  });
  const task = new MemoryServer().add(
    { id: "p" } as Schemas["ProjectDetail"],
    {
      task: { id: "t", state: "todo", round: 1 },
      project: { id: "p", name: "Names", instructions: "", workflow: {} },
      item: { id: "i", key: "one", modality: "text", content: { text: "Ada met Grace" } },
      response_order: [],
      former_parts: [],
      label_schema: {
        classes: [{ id: "person", name: "Person", color: "#2563EB", kinds: ["span"] }],
      },
      work: { id: "a", stage: "annotate", state: "active", version: 0, active_ms: 0 },
      annotations: [found("grace", 8, 13), found("ada", 0, 3)],
      others: [],
      comments: [],
    } as unknown as Workspace,
  );
  const session = new EditorSession(task.workspace());
  render(
    <QueryClientProvider client={queries}>
      <MemoryRouter>
        <TooltipProvider>
          <SessionProvider session={session}>
            <EditorActionsProvider
              value={{ permissions: [], trial: "beside" } as unknown as EditorActions}
            >
              <TextEditor />
            </EditorActionsProvider>
          </SessionProvider>
        </TooltipProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  const press = (key: string) => fireEvent.keyDown(document.body, { key, code: key });
  const selected = () => [...session.state.selected];

  expect(screen.getByRole("group", { name: "What is left to check" }).textContent).toContain("2");
  press("Enter");
  expect(selected()).toEqual(["ada"]);
  fireEvent.click(screen.getByRole("button", { name: /^Right/ }));
  expect(selected()).toEqual(["grace"]);
  expect(screen.queryByRole("toolbar", { name: "Class of these words" })).toBeNull();
  press("Delete");
  expect([...session.state.labels.keys()]).toEqual(["ada"]);

  // The words are free again, and wait for another class.
  expect(screen.getByRole("group", { name: "What you are doing" }).textContent).toContain("Grace");
  press("Enter");
  expect([...session.state.labels.values()].map((l) => l.source)).toEqual(["model", "human"]);
  await session.close();
});
