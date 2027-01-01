import { render } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { Schemas } from "@/api/client";
import { TooltipProvider } from "@/ui";
import { SessionProvider } from "../context";
import { MemoryServer } from "../memory";
import { EditorSession } from "../session";
import type { Workspace } from "../types";
import { Suggestions } from "./Suggestions";

vi.mock("../Frame", () => ({ useEditorActions: () => ({ permissions: [] }) }));
vi.mock("@/shell/project", () => ({ useProjectQuery: () => ({}) }));
vi.mock("@/api/client", async (real) => ({
  ...(await real<object>()),
  api: { useQuery: () => ({}) },
}));

it.each([
  ["annotate", "2 suggestions to check"],
  ["review", "1 suggestion to check"],
])("counts what is suggested, and in a review no answers: %s", async (stage, line) => {
  const suggested = { attributes: {}, source: "model", confidence: null, edited: false };
  const task = new MemoryServer().add(
    { id: "p" } as Schemas["ProjectDetail"],
    {
      task: { id: "t", state: "todo", round: 1 },
      project: { id: "p", name: "Cars", instructions: "", workflow: {} },
      item: { id: "i", key: "a.jpg", modality: "image", content: null },
      label_schema: { questions: [{ id: "wet", title: "Wet?", type: "boolean" }] },
      work: { id: "a", stage, state: "active", version: 0, active_ms: 0 },
      annotations: [
        { id: "1", kind: "answer", class_id: "wet", data: { value: true }, ...suggested },
        { id: "2", kind: "bbox", class_id: "car", data: { x: 0, y: 0, w: 9, h: 9 }, ...suggested },
      ],
      others: [],
      comments: [],
    } as unknown as Workspace,
  );
  const session = new EditorSession(task.workspace());
  const page = render(
    <TooltipProvider>
      <SessionProvider session={session}>
        <Suggestions />
      </SessionProvider>
    </TooltipProvider>,
  );
  expect(page.queryByText(line)).not.toBeNull();
  await session.close();
});
