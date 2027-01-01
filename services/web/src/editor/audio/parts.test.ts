import { expect, it, vi } from "vitest";
import type { Schemas } from "@/api/client";
import { confirm } from "@/ui";
import { MemoryServer } from "../memory";
import { EditorSession } from "../session";
import type { Label, Workspace } from "../types";
import { Parts } from "./parts";
import { segmentsOf } from "./segments";

vi.mock("@/ui", () => ({ confirm: vi.fn(async () => false) }));

/** Six parts of a second, of which the last one is shorter, and the first two are on screen. */
function open(...given: [classId: string, start: number, end: number, source?: string][]) {
  const of = (id: string) => ({ id, name: id, color: "#D55E00", kinds: ["segment"] });
  const task = new MemoryServer().add(
    { id: "p" } as Schemas["ProjectDetail"],
    {
      task: { id: "t", state: "todo", round: 1 },
      project: { id: "p", name: "Nights", instructions: "", workflow: {} },
      item: { id: "i", key: "a.edf", modality: "series", content: null },
      response_order: [],
      label_schema: { classes: [of("n1"), of("n2")] },
      work: { id: "a", stage: "annotate", state: "active", version: 0, active_ms: 0 },
      annotations: given.map(([class_id, start_ms, end_ms, source = "human"], i) => ({
        ...{ id: `l${i}`, class_id, kind: "segment", data: { start_ms, end_ms } },
        ...{ attributes: {}, source, edited: false },
      })) as unknown as Label[],
      others: [],
      comments: [],
    } as unknown as Workspace,
  );
  const session = new EditorSession(task.workspace());
  session.setDrawing(true);
  const parts = new Parts(1000, {
    ...{ session, duration: 5400, shown: { start: 0, end: 2000 } },
    ...{ isInParts: () => true, marked: () => {} },
  });
  const said = () =>
    segmentsOf(session.state.labels).map(
      ({ label, start, end }) =>
        `${label.class_id} ${start}-${end}${label.source === "human" || label.edited ? "" : "?"}`,
    );
  return { session, parts, said };
}

it("cuts a label where a part of it gets another class, and joins those of one class", () => {
  const { parts, said, session } = open(["n1", 0, 5400]);
  parts.mark(2);
  session.pickClass("n2");
  expect(said()).toEqual(["n1 0-2000", "n2 2000-3000", "n1 3000-5400"]);
  expect(parts.marked).toEqual({ start: 3000, end: 4000 });
  parts.mark(2);
  session.pickClass("n1");
  expect(said()).toEqual(["n1 0-5400"]);
  parts.mark(5);
  parts.clear();
  expect(said()).toEqual(["n1 0-5000"]);
});

it("labels only what somebody can see, and relabels up to the next change", () => {
  const { parts, said } = open(["n1", 3000, 5000]);
  parts.label("n2", true);
  expect(said()).toEqual(["n2 0-2000", "n1 3000-5000"]);
  parts.mark(3);
  parts.label("n2", true);
  expect(said()).toEqual(["n2 0-2000", "n2 3000-5000"]);
  expect(parts.unlabeled).toEqual([
    { start: 2000, end: 3000 },
    { start: 5000, end: 5400 },
  ]);
  parts.next();
  expect(parts.marked.start).toBe(2000);
});

it("asks before parts without a label are submitted, and goes to the next one", async () => {
  const { parts, session } = open(["n1", 0, 3000]);
  expect(await session.beforeSubmit?.()).toMatchObject([{ annotation_id: null }]);
  expect(vi.mocked(confirm).mock.lastCall![0].title).toBe("3 of 6 parts have no label");
  expect(parts.marked.start).toBe(3000);
  parts.mark(4);
  await session.beforeSubmit?.();
  expect(parts.marked.start).toBe(4000);
  parts.mark(3, 5);
  parts.label("n2");
  expect(await session.beforeSubmit?.()).toBeUndefined();
});

it("goes from change to change, and a suggestion counts as checked when all of it was", () => {
  const { parts, said } = open(["n1", 0, 2000, "model"], ["n2", 2000, 5400, "model"]);
  parts.jump(1);
  expect(parts.marked.start).toBe(2000);
  parts.label("n2");
  expect(said()).toEqual(["n1 0-2000?", "n2 2000-5400?"]);
  parts.jump(-1);
  expect(parts.marked.start).toBe(2000);
  parts.jump(-1);
  parts.label("n1", true);
  expect(said()).toEqual(["n1 0-2000", "n2 2000-5400?"]);
});
