import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { Schemas } from "@/api/client";
import { Journal, leftBehind } from "./journal";
import { recall, sendLeftBehind } from "./later";
import { MemoryServer, type MemoryTask } from "./memory";
import { missing } from "./required";
import { EditorSession } from "./session";
import { type Label, newId, type Workspace } from "./types";

const WORKSPACE = {
  task: { id: "t1", state: "todo", round: 1, batch_name: null, due_at: null },
  project: { id: "p1", name: "Cars", instructions: "", workflow: {} },
  item: { id: "i1", key: "a.jpg", modality: "image", content: null },
  response_order: [],
  former_parts: [],
  label_schema: {
    classes: [
      { id: "car", name: "Car", color: "#2563EB", kinds: ["bbox"] },
      { id: "truck", name: "Truck", color: "#DC2626", kinds: ["bbox"] },
    ],
    questions: [{ id: "blurry", title: "Blurry?", type: "boolean", required: true }],
    relations: [{ id: "tows", name: "tows" }],
  },
  work: { id: "a1", stage: "annotate", state: "active", version: 0, active_ms: 0 },
  annotations: [],
  others: [],
  returned_because: null,
  comments: [],
} as unknown as Workspace;

const box = (x: number) => ({
  class_id: "car",
  kind: "bbox" as const,
  data: { x, y: 0, w: 10, h: 10 },
});
type NewLabel = Parameters<EditorSession["add"]>[0];
const xs = (labels: Iterable<Label>) =>
  [...labels].flatMap((l) => ("x" in l.data ? [l.data.x] : []));

const said = vi.hoisted((): string[] => []);
vi.mock("@/ui", async (real) => ({
  ...(await real<object>()),
  toast: (text: string) => void said.push(text),
}));

let server: MemoryServer;
let task: MemoryTask;
let sessions: EditorSession[];
const open = () => {
  const session = new EditorSession(task.workspace());
  sessions.push(session);
  return session;
};

beforeEach(() => {
  server = new MemoryServer();
  task = server.add({ id: "p1" } as Schemas["ProjectDetail"], WORKSPACE);
  sessions = [];
  said.length = 0;
  vi.stubGlobal("fetch", server.answer);
});
afterEach(async () => {
  server.online = true;
  for (const session of sessions) await session.close();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("saving", () => {
  it("saves by itself shortly after a change", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const session = open();
    session.add(box(1));
    expect(session.state.save).toBe("unsaved");
    await vi.advanceTimersByTimeAsync(900);
    vi.useRealTimers();
    await vi.waitFor(() => expect(session.state.save).toBe("saved"));
    expect(xs(task.labels.values())).toEqual([1]);
  });

  it("sends only the keyframes of a long track that changed", async () => {
    const sent: Schemas["SaveIn"][] = [];
    vi.stubGlobal("fetch", async (request: Request) => {
      if (request.method === "PUT") sent.push(await request.clone().json());
      return server.answer(request);
    });
    const session = open();
    const at = (frame: number, x: number) => ({ frame, shape: { x, y: 0, w: 5, h: 5 } });
    const keyframes = Array.from({ length: 40 }, (_, n) => at(n, n));
    const data = { keyframes, end_frame: 39 };
    const id = session.add({ class_id: "car", kind: "bbox", data } as unknown as NewLabel);
    await session.flush();
    const changed = keyframes.with(7, at(7, 99)).slice(0, -1);
    session.update(id, { data: { keyframes: changed, end_frame: 38 } } as unknown as Label);
    await session.flush();
    expect(sent[1]).toMatchObject({
      upserts: [],
      tracks: [{ id, gone: [39], end_frame: 38, keyframes: [at(7, 99)] }],
    });
    expect(task.labels.get(id)!.data).toMatchObject({ keyframes: changed, end_frame: 38 });
  });

  it("tells the server that a task is open, which it may have given out ahead", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const sent: { active_ms: number }[] = [];
    vi.stubGlobal("fetch", async (request: Request) => {
      sent.push(await request.clone().json());
      return server.answer(request);
    });
    open();
    await vi.advanceTimersByTimeAsync(1500);
    vi.useRealTimers();
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.active_ms).toBeGreaterThan(1000);
  });

  it("saves nothing while the work is on its way back", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const sent: string[] = [];
    vi.stubGlobal("fetch", async (request: Request) => {
      sent.push(`${request.method} ${request.url.split("/").at(-1)}`);
      await new Promise((done) => setTimeout(done, 3000));
      return Response.json({ state: "todo", problems: [] });
    });
    const back = open().sendBack("Look again");
    await vi.advanceTimersByTimeAsync(4000); // long enough to tell the server that somebody is here
    await back;
    expect(sent).toEqual(["POST return"]);
  });

  it("sends one request after the other, so that none overtakes another", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    let [now, most] = [0, 0];
    vi.stubGlobal("fetch", async (request: Request) => {
      most = Math.max(most, ++now);
      await new Promise((done) => setTimeout(done, 1500));
      now -= 1;
      return server.answer(request);
    });
    const session = open();
    await vi.advanceTimersByTimeAsync(1300); // the server is being told that somebody is here
    session.add(box(1));
    await vi.advanceTimersByTimeAsync(4000);
    vi.useRealTimers();
    await vi.waitFor(() => expect(session.state.save).toBe("saved"));
    expect([now, most]).toEqual([0, 1]);
    expect(xs(task.labels.values())).toEqual([1]);
  });

  it("loses nothing when somebody moves on right after a change", async () => {
    const session = open();
    session.add(box(1));
    session.add(box(2));
    expect(await session.close()).toBe(true);
    expect(xs(task.labels.values())).toEqual([1, 2]);
  });

  it("sends very many labels in several requests, because the server takes 20,000 at once", async () => {
    const sizes: number[] = [];
    vi.stubGlobal("fetch", async (request: Request) => {
      if (request.method === "PUT") {
        sizes.push((await request.clone().json()).upserts.length);
      }
      return server.answer(request);
    });
    const session = open();
    session.change((draft) => {
      for (let n = 0; n < 25_000; n++)
        draft.put({ ...box(n), id: newId(), attributes: {}, source: "model" } as unknown as Label);
    });
    expect(await session.flush()).toBe(true);
    expect(sizes.filter(Boolean)).toEqual([10_000, 10_000, 5_000]);
    expect(task.labels.size).toBe(25_000);
  });

  it("sends a label again when it changed while it was being saved", async () => {
    const session = open();
    const id = session.add(box(1));
    server.during = () => session.update(id, { data: { x: 5, y: 0, w: 10, h: 10 } });
    await session.flush();
    expect(xs(task.labels.values())).toEqual([5]);
    expect(session.state.save).toBe("saved");
  });

  it("keeps the labels of both windows when two of them save", async () => {
    const first = open();
    const second = open();
    first.add(box(1));
    await first.flush();
    second.add(box(2));
    expect(await second.flush()).toBe(true);
    expect(xs(task.labels.values())).toEqual([1, 2]);
    expect(xs(second.state.labels.values())).toEqual([1, 2]);
    expect([first.state.joined, second.state.joined]).toEqual([false, true]);
  });

  it("says so while the server cannot be reached, and saves once it can", async () => {
    const session = open();
    server.online = false;
    session.add(box(1));
    expect(await session.flush()).toBe(false);
    expect(session.state.save).toBe("offline");
    server.online = true;
    window.dispatchEvent(new Event("online"));
    await vi.waitFor(() => expect(session.state.save).toBe("saved"));
    expect(task.labels.size).toBe(1);
  });

  it("brings changes back after a crash", async () => {
    const session = open();
    server.online = false;
    session.add(box(1));
    await session.flush();
    // The tab is gone here. Later somebody opens the task again.
    server.online = true;
    const again = open();
    expect(await again.restore()).toBe(1);
    await again.flush();
    expect(xs(task.labels.values())).toEqual([1]);
  });

  it("sends work of a task that was closed without a connection", async () => {
    const session = open();
    server.online = false;
    session.add(box(7));
    expect(await session.close()).toBe(false);
    server.online = true;
    await sendLeftBehind();
    expect(xs(task.labels.values())).toEqual([7]);
  });

  it("leaves the work of an open task to its editor when the connection comes back", async () => {
    server.online = false;
    const session = open();
    session.add(box(7));
    expect(await session.flush()).toBe(false);
    server.online = true;
    await sendLeftBehind();
    expect(task.labels.size).toBe(0);
    expect(await session.flush()).toBe(true);
    expect(session.state.joined).toBe(false);
  });

  it("saves the others when the server refuses one label", async () => {
    const session = open();
    const bad = session.add({ ...box(1), class_id: "gone" });
    session.add(box(2));
    expect(await session.flush()).toBe(false);
    expect(session.state.save).toBe("refused");
    expect(session.state.problems[0]).toMatchObject({ annotation_id: bad });
    expect(xs(task.labels.values())).toEqual([2]);
    session.update(bad, { class_id: "car" });
    expect(await session.flush()).toBe(true);
    expect(session.state.problems).toEqual([]);
    expect(task.labels.size).toBe(2);
  });

  it("stops when the task went to somebody else", async () => {
    const session = open();
    session.add(box(1));
    server.answer = async () =>
      Response.json(
        { code: "not_yours", message: "This task is no longer assigned to you", fields: [] },
        { status: 409 },
      );
    vi.stubGlobal("fetch", server.answer);
    expect(await session.flush()).toBe(false);
    expect(session.state).toMatchObject({ save: "lost", readOnly: true });
  });
});

describe("submitting", () => {
  it("asks nothing about answers to questions that are gone or do not apply any more", async () => {
    const session = open();
    const { workspace } = session.state;
    const ask = (id: string, on?: string) => ({
      ...{ id, title: id, type: "boolean", required: true },
      ...(on && { show_if: { field: on, any_of: [true] } }),
    });
    const answer = (id: string, value: boolean) =>
      session.add({ class_id: id, kind: "answer", data: { value } });
    session.store.setState({
      workspace: {
        ...workspace,
        label_schema: { questions: [ask("why", "moves"), ask("moves", "one"), ask("one")] },
      } as unknown as Workspace,
    });
    answer("gone", true);
    answer("one", true);
    answer("moves", true);
    const fields = async () => (await session.submit()).problems.map((p) => p.field);
    expect(await fields()).toEqual(["why"]);
    session.answer("one", false);
    const { label_schema, item } = session.state.workspace;
    expect(missing(label_schema, item.content, session.state.labels)).toEqual([]);
  });

  it("asks for missing answers first, then sends the last changes with it", async () => {
    const session = open();
    session.add(box(1));
    const refused = await session.submit();
    expect(refused.problems.map((p) => p.field)).toEqual(["blurry"]);
    expect(task.submitted).toBe(false);
    session.answer("blurry", false);
    expect((await session.submit()).problems).toEqual([]);
    expect(task.submitted).toBe(true);
    expect(task.labels.size).toBe(2);
    expect(session.state.readOnly).toBe(true);
  });

  it("saves nothing beside it, however long it is on its way", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const session = open();
    session.answer("blurry", false);
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (request: Request) => {
      asked.push(request.method);
      const answer = await server.answer(request);
      await new Promise((then) => setTimeout(then, 3000));
      return answer;
    });
    const submitted = session.submit();
    await vi.advanceTimersByTimeAsync(1000);
    session.answer("blurry", true); // meant for the next task
    await vi.advanceTimersByTimeAsync(3000);
    expect((await submitted).problems).toEqual([]);
    expect(asked).toEqual(["POST"]);
    expect([...task.labels.values()].map((l) => l.data)).toEqual([{ value: false }]);
    expect(await session.close()).toBe(true);
  });

  it("saves what a submission that failed was meant to take along", async () => {
    const session = open();
    session.answer("blurry", false);
    vi.stubGlobal("fetch", (request: Request) =>
      request.method === "POST" ? Response.error() : server.answer(request),
    );
    await expect(session.submit()).rejects.toThrow();
    await vi.waitFor(() => expect(task.labels.size).toBe(1), { timeout: 3000 });
    expect(session.state.save).toBe("saved");
  });

  it("stops at labels whose class is gone, which get another one digit after digit", async () => {
    const old = { ...box(1), class_id: "van", attributes: { seats: 7 } };
    for (const id of ["o1", "o2"]) task.labels.set(id, { ...old, id } as unknown as Label);
    const session = open();
    session.answer("blurry", false);
    session.store.setState({ drawing: true });
    const { problems } = await session.submit();
    expect(problems.map((p) => p.annotation_id)).toEqual(["o1", "o2"]);
    session.select(["o1"]);
    session.pickClass("car");
    expect([...session.state.selected]).toEqual(["o2"]);
    session.pickClass("car");
    expect((await session.submit()).problems).toEqual([]);
    const saved = [...task.labels.values()].filter((l) => l.kind === "bbox");
    expect(saved.map((l) => [l.class_id, l.attributes])).toEqual([
      ["car", {}],
      ["car", {}],
    ]);
  });
});

describe("going on to the next task", () => {
  it("does not turn the screen read-only when more work follows, and changes nothing anymore", async () => {
    const session = open();
    session.goesOn = true;
    await session.submit();
    expect(session.state.reminded).toBe(1);
    session.answer("blurry", true);
    expect((await session.submit()).problems).toEqual([]);
    expect(session.state.readOnly).toBe(false);
    session.add(box(1));
    expect(xs(session.state.labels.values())).toEqual([]);
    const later = vi.fn(server.answer);
    vi.stubGlobal("fetch", later);
    session.look("what is still on the screen");
    await session.close();
    expect(later).not.toHaveBeenCalled();
  });
});

describe("finishing without a connection", () => {
  const ME = "00000000-0000-7000-8000-000000000001"; // as the server in memory calls them
  const submits = () => server.requests.filter((r) => r === "POST /tasks/t1/submit").length;
  const finished = async (by = ME) => {
    const session = open();
    session.answer("blurry", false);
    server.online = false;
    expect(await session.submit(by)).toMatchObject({ waits: true, problems: [] });
    await session.close();
    server.online = true;
    server.requests.length = 0;
    return session;
  };
  afterEach(async () => {
    task.submitted = false; // so that nothing is left for the next test
    for (const { id, taskId, stage } of await leftBehind())
      await new Journal(id, taskId, stage).write(new Map());
  });

  it("submits it once when the connection is back, however often it is tried", async () => {
    await finished();
    await Promise.all([sendLeftBehind(), sendLeftBehind()]);
    expect([task.submitted, task.labels.size, submits()]).toEqual([true, 1, 1]);
    expect(await leftBehind()).toEqual([]);
  });

  it("does not submit again what arrived, when only the answer of the server was lost", async () => {
    const session = open();
    session.answer("blurry", false);
    vi.stubGlobal("fetch", async (request: Request) => {
      await server.answer(request);
      throw new TypeError("Failed to fetch");
    });
    expect((await session.submit(ME)).waits).toBe(true);
    expect(task.submitted).toBe(true);
    await session.close();
    vi.stubGlobal("fetch", server.answer);
    await sendLeftBehind();
    expect([submits(), said]).toEqual([1, []]);
    expect(await leftBehind()).toEqual([]);
  });

  it("leaves the work of somebody else who used this browser alone", async () => {
    await finished("somebody else");
    await sendLeftBehind();
    expect([task.submitted, server.requests]).toEqual([false, ["GET /me"]]);
    expect(await leftBehind()).toHaveLength(1);
  });

  it("says so when the server refuses it, and keeps the labels", async () => {
    await finished();
    const message = "Somebody else is working on this task";
    vi.stubGlobal("fetch", async (request: Request) =>
      request.method === "GET"
        ? server.answer(request)
        : Response.json({ code: "task_taken", message, fields: [] }, { status: 409 }),
    );
    await sendLeftBehind();
    expect(said).toEqual([`“a.jpg” could not be submitted: ${message}`]);
    expect((await leftBehind()).map((e) => [e.changes.size, e.finish])).toEqual([[1, null]]);
  });

  it("has it back before it was sent, with everything that was labeled", async () => {
    const session = await finished();
    expect(await recall(session)).toBe(true);
    const again = new EditorSession(session.asSaved);
    sessions.push(again);
    expect(await again.restore()).toBe(1);
    await sendLeftBehind();
    expect([task.submitted, again.answerTo("blurry")?.data.value]).toEqual([false, false]);
    expect(await recall(session)).toBe(false);
  });
});

describe("changing labels", () => {
  it("gives a digit to the label that was chosen, and never to the one that was just drawn", () => {
    const session = open();
    session.store.setState({ drawing: true });
    const chosen: (string | undefined)[] = [];
    session.onPickClass = (id, isGiven) => chosen.push(isGiven ? id : undefined);
    const classes = () => [...session.state.labels.values()].map((l) => l.class_id);
    const first = session.add(box(1));
    session.select([first]);
    session.pickClass("truck");
    expect(classes()).toEqual(["car"]);
    session.select([session.add(box(2))]);
    session.select([first]);
    session.pickClass("truck");
    expect(classes()).toEqual(["truck", "car"]);
    expect(chosen).toEqual([undefined, "truck"]);
  });

  it("gives a digit to the next label once somebody takes a tool after correcting one", () => {
    const session = open();
    const classes = () => [...session.state.labels.values()].map((l) => l.class_id);
    session.add(box(1));
    session.select(session.state.labels.keys()); // can be read only once
    session.setDrawing(true);
    session.pickClass("truck");
    expect(classes()).toEqual(["car"]);
    session.setDrawing(false);
    session.pickClass("truck");
    expect(classes()).toEqual(["truck"]);
  });

  it("undoes and redoes, also on the server", async () => {
    const session = open();
    const first = session.add(box(1));
    session.add(box(2));
    session.remove([first]);
    session.undo();
    expect(xs(session.state.labels.values())).toEqual([1, 2]);
    session.undo();
    await session.flush();
    expect(xs(task.labels.values())).toEqual([1]);
    session.redo();
    await session.flush();
    expect(xs(task.labels.values())).toEqual([1, 2]);
    expect(session.state).toMatchObject({ canUndo: true, canRedo: true });
  });

  it("makes quick changes of the same kind one step", () => {
    const session = open();
    const id = session.add(box(0));
    for (const x of [1, 2, 3])
      session.update(id, { data: { x, y: 0, w: 10, h: 10 } }, `nudge:${id}`);
    session.undo();
    expect(xs(session.state.labels.values())).toEqual([0]);
  });

  it("deletes relations together with what they join", () => {
    const session = open();
    const [a, b] = [session.add(box(1)), session.add(box(2))];
    session.add({ class_id: "tows", kind: "relation", data: { source: a, target: b } });
    session.remove([b]);
    expect(session.state.labels.size).toBe(1);
    session.undo();
    expect(session.state.labels.size).toBe(3);
  });

  it("marks suggestions of a model as edited only when they really changed", () => {
    const session = open();
    const id = session.add({ ...box(1), source: "model", confidence: 0.8 });
    session.update(id, { data: { h: 10, w: 10, y: 0, x: 1 } });
    expect(session.state.labels.get(id)?.edited).toBe(false);
    session.update(id, { data: { x: 2, y: 0, w: 10, h: 10 } });
    expect(session.state.labels.get(id)?.edited).toBe(true);
  });

  it("confirms a suggested answer that is chosen, and takes it away when chosen again", () => {
    const session = open();
    const suggest = () =>
      session.add({ class_id: "blurry", kind: "answer", data: { value: true }, source: "model" });
    for (const chosen of [null, true]) {
      const id = suggest();
      session.answer("blurry", chosen);
      expect(session.state.labels.get(id)).toMatchObject({ edited: true, data: { value: true } });
      session.answer("blurry", null);
      expect(session.answerTo("blurry")).toBeUndefined();
    }
  });

  it("drops the reason of a model with its answer, but keeps what somebody wrote", () => {
    const session = open();
    const data = { value: true, note: "The sky is not sharp" };
    session.add({ class_id: "blurry", kind: "answer", data, source: "model" });
    session.answer("blurry", false);
    expect(session.answerTo("blurry")?.data).toEqual({ value: false });

    // Agreeing with the answer does not make its reason that of a person, who was not asked.
    session.answer("blurry", null);
    session.add({ class_id: "blurry", kind: "answer", data, source: "model" });
    session.answer("blurry", null);
    session.answer("blurry", false);
    expect(session.answerTo("blurry")?.data).toEqual({ value: false });

    const { workspace } = session.state;
    const questions = [{ ...workspace.label_schema.questions![0]!, explain: true }];
    const label_schema = { ...workspace.label_schema, questions };
    session.store.setState({ workspace: { ...workspace, label_schema } });
    session.explain("blurry", "It is meant to look like that");
    session.answer("blurry", true);
    expect(session.answerTo("blurry")?.data.note).toBe("It is meant to look like that");
  });
});

describe("newId", () => {
  it("makes unique ids that sort by time, also when the clock is set back", () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() - 1000);
    onTestFinished(() => clock.mockRestore());
    const ids = Array.from({ length: 5000 }, newId);
    expect(new Set(ids).size).toBe(5000);
    expect(ids).toEqual(ids.toSorted());
    expect(ids[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});
