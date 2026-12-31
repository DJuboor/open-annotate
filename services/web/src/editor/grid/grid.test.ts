import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { LabelSchema, Question } from "../types";
import { between, tilesAlong, wallsFor, whyNoGrid } from "./fit";
import { answerOf, GridWork, nextOpen, progressIn } from "./work";

const blurry = { id: "blurry", title: "Blurry?", type: "boolean", required: true } as Question;
const schema = { classes: [], questions: [blurry], relations: [] } as unknown as LabelSchema;

/** Behaves like the endpoints the page uses: versions, tasks that are gone, no connection. */
class FakeServer {
  tasks = new Map([1, 2, 3].map((i) => [`t${i}`, { version: 0, state: "active", labels: [] }]));
  online = true;
  released: string[] = [];
  answer = async (request: Request): Promise<Response> => {
    const [, kind, id, action] = new URL(request.url).pathname.replace("/api/v1", "").split("/");
    if (!this.online) throw new TypeError("Failed to fetch");
    const body = request.method === "GET" ? null : await request.json();
    if (action === "next-page")
      return Response.json(
        [...this.tasks]
          .filter(([, t]) => t.state === "active")
          .map(([task_id, t]) => ({
            ...{ task_id, work_id: `w-${task_id}`, version: t.version, state: t.state },
            ...{ item_key: task_id, annotations: t.labels, preview: "Hi", was_returned: false },
          })),
      );
    if (action === "answers")
      return Response.json(
        body.tasks.map(({ task_id, base_version, upserts }: Record<string, never>) => {
          const task = this.tasks.get(String(task_id));
          if (!task) return { task_id, error: "Task not found" };
          if (task.version !== base_version) return { task_id, error: "Changed elsewhere" };
          Object.assign(task, { state: "submitted", labels: upserts });
          return { task_id, state: "done", problems: [] };
        }),
      );
    const task = kind === "tasks" ? this.tasks.get(id!) : undefined;
    if (!task) return Response.json({ code: "not_found", message: "Gone" }, { status: 404 });
    if (action === "release") this.released.push(id!);
    if (action === "annotations") Object.assign(task, { version: 1, labels: body.upserts });
    return Response.json({
      work: { state: task.state, version: task.version },
      annotations: task.labels,
      others: [],
    });
  };
}

let server: FakeServer;
let work: GridWork;
beforeEach(async () => {
  server = new FakeServer();
  vi.stubGlobal("fetch", server.answer);
  work = new GridWork("p1", schema, 12);
  await work.fill();
});
afterEach(() => work.close());

it("submits every item it can and keeps the others with the reason", async () => {
  work.answer(["t1", "t2", "t3"], blurry, true);
  server.tasks.get("t1")!.version = 4; // saved from another window
  server.tasks.delete("t2");
  const done = await work.submit();
  expect(done.map((t) => t.task.task_id).sort()).toEqual(["t1", "t3"]);
  expect(work.state.tiles).toMatchObject([{ task: { task_id: "t2" }, lost: true }]);
  work.dismiss("t2");
  expect(work.state.tiles).toEqual([]);
});

it("keeps answers without a connection and gives back what was not answered", async () => {
  work.answer(["t1"], blurry, false);
  server.online = false;
  expect(await work.submit()).toEqual([]);
  const [tile] = work.state.tiles;
  expect(answerOf(tile!, "blurry")?.data.value).toBe(false);
  expect(tile!.error).toBeTruthy();
  server.online = true;
  await work.close();
  expect(server.released.sort()).toEqual(["t2", "t3"]);
  expect(server.tasks.get("t1")!.labels).toHaveLength(1);
});

it("says which projects fit", () => {
  const why = (questions: object[], modality = "image", classes: object[] = []) =>
    whyNoGrid({ modality, label_schema: { classes, questions } } as never);
  expect(why([blurry])).toBeNull();
  expect(why([blurry, { id: "n", title: "Notes", type: "text" }])).toBeNull();
  expect(why([blurry, { id: "n", title: "Notes", type: "text", required: true }])).toMatch(/Notes/);
  expect(why([blurry], "video")).toBeTruthy();
  expect(why([blurry], "image", [{ id: "car" }])).toBeTruthy();
  expect(why([])).toBeTruthy();
});

it("selects a rectangle", () => {
  expect(between(6, 1, 5, 12)).toEqual([1, 6]);
  expect(between(2, 5, 5, 7)).toEqual([0, 1, 2, 5, 6]);
});

it("takes back a whole sweep at once", () => {
  work.answer(["t1"], blurry, false);
  for (const id of ["t1", "t2", "t3"]) work.answer([id], blurry, true, "sweep");
  const values = () => work.state.tiles.map((t) => answerOf(t, "blurry")?.data.value);
  expect(values()).toEqual([true, true, true]);
  work.undo();
  expect(values()).toEqual([false, undefined, undefined]);
});

it("says where it took an answer back, so that the next one lands there", () => {
  work.answer(["t2"], blurry, false);
  expect(work.undo()).toEqual({ index: 1, question: "blurry" });
  work.answer(["t2", "t3"], blurry, true);
  expect(work.undo()).toEqual({ index: 1, question: "blurry" });
  expect(work.undo()).toBeNull();
});

it("fills a window with tiles, and leaves none out when a sweep is quick", () => {
  const walls = wallsFor(1440, 780, 4 / 3);
  expect(walls[0]).toEqual({ columns: 2, rows: 1 });
  expect(walls.every((w) => w.columns * w.rows <= 60)).toBe(true);
  expect(wallsFor(390, 650, 1.1).at(-1)).toEqual({ columns: 4, rows: 7 });
  // From the first tile of the first row to the last one of the second.
  const crossed = tilesAlong({ columns: 4, rows: 2 }, [0.1, 0.4], [0.9, 0.7]);
  expect(crossed).toEqual([0, 1, 5, 6, 7]);
});

it("goes to the required question that is left, and says what is missing in words", () => {
  const urgent = { ...blurry, id: "urgent", title: "Urgency" } as Question;
  const notes = { ...blurry, id: "notes", title: "Notes", required: false } as Question;
  const questions = [blurry, notes, urgent];
  const says = (current: Question) => progressIn(work.state.tiles, questions, 0, current);
  expect(says(blurry)).toBe("0 of 3 answered");
  work.answer(["t1", "t2"], blurry, true);
  expect(says(blurry)).toBe("2 of 3 have “Blurry?”, “Urgency” is left");
  expect(nextOpen(work.state.tiles, questions, urgent)).toBe(blurry);
  work.answer(["t3"], blurry, false);
  expect(nextOpen(work.state.tiles, questions, blurry)).toBe(urgent);
  expect(says(urgent)).toBe("3 of 3 have “Blurry?”, “Urgency” is left");
  work.answer(["t1"], urgent, true);
  expect(says(urgent)).toBe("1 of 3 have “Urgency”");
  work.answer(["t2", "t3"], urgent, true);
  expect(nextOpen(work.state.tiles, questions, urgent)).toBeUndefined();
});
