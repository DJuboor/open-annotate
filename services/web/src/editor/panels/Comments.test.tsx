import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { http, type Schemas } from "@/api/client";
import { bringIntoSight } from "@/lib/scroll";
import { TooltipProvider } from "@/ui";
import { SessionProvider } from "../context";
import { MemoryServer } from "../memory";
import { EditorSession } from "../session";
import type { Workspace } from "../types";
import { Comments } from "./Comments";

vi.mock("@/shell/me", () => ({ useMe: () => ({ id: "sam" }) }));
vi.mock("@/lib/media", () => ({ useMedia: () => false }));
vi.mock("@/lib/scroll", () => ({ bringIntoSight: vi.fn() }));

/**
 * Given the comments of a task, the caret is in their field, what was sent is brought into sight,
 * and Escape closes them, also while the caret is there.
 */
it("takes a comment without the mouse", async () => {
  const task = new MemoryServer().add(
    { id: "p" } as Schemas["ProjectDetail"],
    {
      task: { id: "t", state: "todo", round: 1 },
      project: { id: "p", name: "Cars", instructions: "", workflow: {} },
      item: { id: "i", key: "a.jpg", modality: "image", content: null },
      label_schema: {},
      work: { id: "a", stage: "annotate", state: "active", version: 0, active_ms: 0 },
      annotations: [],
      others: [],
      comments: [],
    } as unknown as Workspace,
  );
  const session = new EditorSession(task.workspace());
  const close = vi.fn();
  render(
    <TooltipProvider>
      <SessionProvider session={session}>
        <Comments onClose={close} />
      </SessionProvider>
    </TooltipProvider>,
  );
  const field = screen.getByRole("textbox");
  expect(document.activeElement).toBe(field);
  const made = { id: "c", body: "Is a van a car?", created_at: "2026-01-01T00:00:00Z" };
  vi.spyOn(http, "POST").mockResolvedValue({ data: made } as never);
  fireEvent.change(field, { target: { value: made.body } });
  fireEvent.keyDown(field, { key: "Enter", metaKey: true });
  const sent = (await screen.findByText(made.body, { selector: "p" })).closest("li");
  await vi.waitFor(() => expect(vi.mocked(bringIntoSight).mock.lastCall?.[0]).toBe(sent));
  fireEvent.keyDown(field, { key: "Escape" });
  expect(close).toHaveBeenCalledOnce();
  await session.close();
});
