import { act, fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { Schemas } from "@/api/client";
import { TooltipProvider } from "@/ui";
import { SessionProvider } from "../context";
import { MemoryServer } from "../memory";
import { Review } from "../review/review";
import type { Dispute } from "../review/versions";
import { EditorSession } from "../session";
import type { Workspace } from "../types";
import { Selected } from "./Selected";

const PEOPLE = ["Ann Lee", "Bo Ray"];
const box = (who: number, text: string) => ({
  id: `00000000-0000-0000-0000-00000000000${who}`,
  class_id: "total",
  kind: "bbox",
  data: { x: 0, y: 0, w: 9, h: 9 },
  attributes: { text },
  source: "human",
  edited: false,
});

it("puts the caret into what a reviewer changes by hand, until Enter", async () => {
  vi.stubGlobal("CSS", { escape: (text: string) => text });
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  const boxes = [box(1, "1,900"), box(2, "1,800")];
  const id = (i: number) => `a000000${i}-0000-0000-0000-000000000000`;
  const task = new MemoryServer().add(
    { id: "p" } as Schemas["ProjectDetail"],
    {
      task: { id: "t", state: "review", round: 1 },
      project: { id: "p", name: "Invoices", instructions: "", workflow: {} },
      item: { id: "i", key: "a.pdf", modality: "pdf", content: null },
      response_order: [],
      former_parts: [],
      label_schema: {
        classes: [
          {
            id: "total",
            name: "Total",
            kinds: ["bbox"],
            attributes: [{ id: "text", name: "Text", type: "text" }],
          },
        ],
      },
      work: { id: "r", stage: "review", state: "active", version: 0, active_ms: 0 },
      annotations: [boxes[0]],
      others: PEOPLE.map((name, i) => ({
        assignment_id: id(i),
        user: { id: name, name, has_account: true },
        stage: "annotate",
        state: "submitted",
        annotations: [boxes[i]],
      })),
      comments: [],
    } as unknown as Workspace,
  );
  const session = new EditorSession(task.workspace());
  const review = new Review(session, [
    {
      id: "text",
      about: "attribute",
      class_id: "total",
      name: "text",
      said: boxes.map((b, i) => ({ by: [id(i)], value: b.attributes.text })),
      labels: Object.fromEntries(boxes.map((b, i) => [id(i), [b.id]])),
      joins: [],
    },
  ] as unknown as Dispute[]);
  session.review = review;
  review.goOn();
  render(
    <TooltipProvider>
      <SessionProvider session={session}>
        <Selected />
      </SessionProvider>
    </TooltipProvider>,
  );
  const field = screen.getByRole("textbox", { name: "Text" });
  expect(document.activeElement).not.toBe(field);

  act(() => review.edit());
  expect(document.activeElement).toBe(field);
  fireEvent.change(field, { target: { value: "1,860" } });
  act(() => void fireEvent.keyDown(field, { key: "Enter" }));
  expect(document.activeElement).not.toBe(field);
  expect(review.state.editing).toBe(false);
  expect([...session.state.labels.values()][0]!.attributes).toEqual({ text: "1,860" });
  await session.close();
});
