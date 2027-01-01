import { beforeEach, expect, it, vi } from "vitest";
import { http, type Schemas } from "@/api/client";
import { MemoryServer } from "../../memory";
import { EditorSession } from "../../session";
import type { Track, Workspace } from "../../types";
import { ACTS, here } from "../acts";
import type { Player } from "../player";
import { isDrawn, shapeAt, trackFrom, withKeyframe } from "../tracks";
import type { Engine, Listener } from "./engine";
import { Follower } from "./follower";
import type { Order } from "./run";

vi.hoisted(() => vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} }));

vi.mock("@/api/client", async (original) => ({
  ...(await original<object>()),
  http: { POST: vi.fn() },
}));

const COUNT = 100;
const box = (x: number) => ({ x, y: 10, w: 20, h: 20 });

/** An open video, and a model that says where objects are when the test tells it to. */
function open(modelId: string | null = null) {
  const task = new MemoryServer().add(
    { id: "p" } as Schemas["ProjectDetail"],
    {
      task: { id: "t", state: "todo", round: 1 },
      project: { id: "p", name: "Street", instructions: "", workflow: {} },
      item: { id: "i", key: "a.mp4", modality: "video", content: null, width: 640, height: 360 },
      response_order: [],
      label_schema: { classes: [{ id: "car", name: "Car", color: "#D55E00", kinds: ["bbox"] }] },
      work: { id: "a", stage: "annotate", state: "active", version: 0, active_ms: 0 },
      annotations: [],
      others: [],
      comments: [],
    } as unknown as Workspace,
  );
  const session = new EditorSession(task.workspace());
  const running = new Map<number, Order>();
  let listener: Listener | null = null;
  const engine = {
    open: (_: unknown, heard: Listener) => {
      listener = heard;
    },
    close: () => {},
    follow: (orders: Order[]) => orders.forEach((order) => void running.set(order.job, order)),
    stop: (jobs: number[]) => jobs.forEach((job) => void running.delete(job)),
  };
  const still = { open: (t: Track) => t, close: (t: Track) => t };
  const player = {
    ...still,
    at: 0,
    count: COUNT,
    fps: 25,
    url: "a",
    video: {},
  } as unknown as Player;
  const follower = new Follower(
    session,
    player,
    engine as unknown as Engine,
    null,
    modelId,
    () => {},
  );
  /** Every object moves by a pixel in each frame. */
  const follow = (to: number) => {
    for (const { job, from, to: last } of [...running.values()]) {
      const end = Math.min(to, last);
      const rows = Array.from({ length: Math.max(0, end - from.frame) }, (_, i) => ({
        frame: from.frame + 1 + i,
        box: [from.box[0] + i + 1, 10, 20, 20] as const,
      }));
      const done = end === last ? "end" : null;
      running.set(job, {
        ...running.get(job)!,
        from: { ...from, frame: end, box: rows.at(-1)!.box },
      });
      if (done) running.delete(job);
      listener!.found([{ job, rows, at: end, done }], 20);
    }
  };
  const draw = (frame: number, x: number) =>
    session.add({ kind: "bbox", class_id: "car", data: trackFrom(frame, box(x)) });
  const drag = (id: string, frame: number, x: number) =>
    session.update(id, { data: withKeyframe(track(id)!, frame, { shape: box(x), hidden: false }) });
  const track = (id: string) => session.state.labels.get(id)?.data as Track | undefined;
  const at = (id: string, frame: number) => {
    const shape = track(id) && shapeAt(track(id)!, frame);
    return shape && "x" in shape ? Math.round(shape.x) : null;
  };
  return { session, player, follower, running, follow, draw, drag, track, at };
}
/** A moment later: whatever waits until nobody changes anything has started. */
const calm = () => vi.advanceTimersByTimeAsync(200);

beforeEach(() => {
  vi.useFakeTimers();
});

it("follows what was just drawn in the same track, and one step back takes all of it away", async () => {
  const { session, running, follow, draw, track, at } = open();
  const id = draw(10, 0);
  expect([...running.values()]).toMatchObject([{ from: { frame: 10 }, to: 99 }]);
  follow(40);
  expect([at(id, 30), track(id)!.end_frame]).toEqual([20, 40]);
  follow(99);
  expect(at(id, 99)).toBe(89);
  expect(track(id)!.end_frame).toBeNull();
  const whole = track(id);

  session.undo();
  expect(session.state.labels.size).toBe(0);
  expect(session.state.canUndo).toBe(false);
  session.redo();
  await calm();
  expect(track(id)).toBe(whole);
  expect(running.size).toBe(0);
});

it("makes only what comes after a correction again", async () => {
  const { session, running, follow, draw, drag, track, at } = open();
  const id = draw(0, 0);
  follow(99);
  const before = track(id);
  drag(id, 50, 200);
  await calm();
  expect([...running.values()]).toMatchObject([{ from: { frame: 50 }, drawn: { frame: 50 } }]);
  follow(99);
  expect([at(id, 20), at(id, 50), at(id, 60)]).toEqual([20, 200, 210]);
  expect(
    track(id)!
      .keyframes.filter((k) => !k.computed)
      .map((k) => k.frame),
  ).toEqual([0, 50]);
  session.undo();
  expect(track(id)).toBe(before);
});

it("goes on with what was not finished after steps back and forward", async () => {
  const { session, running, follow, draw, drag, at } = open();
  const id = draw(0, 0);
  follow(30);
  drag(id, 10, 300);
  await calm();
  follow(20);
  session.undo();
  await calm();
  // The first one had come as far as frame 30.
  expect([...running.values()]).toMatchObject([{ from: { frame: 30 } }]);
  follow(99);
  expect(at(id, 80)).toBe(80);
  session.redo();
  await calm();
  expect([...running.values()]).toMatchObject([{ from: { frame: 20 } }]);
  follow(99);
  expect(at(id, 99)).toBe(389);
});

it("stops for what is deleted, and keeps what there is when somebody stops it", async () => {
  const { session, follower, running, follow, draw, track } = open();
  const [a, b] = [draw(0, 0), draw(0, 100)];
  follow(30);
  expect(follower.store.getState().objects).toBe(2);
  session.remove([a]);
  await calm();
  expect([running.size, follower.store.getState().objects]).toEqual([1, 1]);
  follower.stop();
  expect([running.size, track(b)!.end_frame]).toEqual([0, 30]);
});

it("goes on in the second part of a track that is split", async () => {
  const { session, player, follow, draw, track } = open();
  const id = draw(0, 0);
  follow(40);
  session.select([id]);
  ACTS.find((act) => act.keys === "t")!.run(here(session, player, 20));
  await calm();
  follow(99);
  const [second] = session.state.selected;
  expect([track(id)!.end_frame, track(second!)!.end_frame]).toEqual([19, null]);
  expect(
    track(second!)!
      .keyframes.filter(isDrawn)
      .map((k) => k.frame),
  ).toEqual([20]);
});

it("follows what is in view and only stands still, when nothing is selected", async () => {
  const { session, player, follower, running, draw } = open();
  follower.turn(false);
  const ids = [draw(0, 0), draw(0, 100)];
  expect(running.size).toBe(0);
  follower.run(here(session, player, 5), 1);
  expect([...running.values()].map((order) => order.from)).toMatchObject([
    { frame: 5, box: [0, 10, 20, 20] },
    { frame: 5, box: [100, 10, 20, 20] },
  ]);
  session.undo();
  await calm();
  expect([running.size, ids.map((id) => session.state.labels.has(id))]).toEqual([0, [true, true]]);
});

it("submits once everything is followed, and not when somebody goes on working", async () => {
  const { session, follow, draw, drag } = open();
  const id = draw(0, 0);
  const first = session.beforeSubmit!();
  await calm();
  drag(id, 50, 7);
  expect(await first).toMatchObject([{ message: expect.stringMatching(/^Not submitted/) }]);

  await calm();
  let result: unknown = "waits";
  void session.beforeSubmit!()!.then((problems) => {
    result = problems;
  });
  await calm();
  follow(60);
  await calm();
  expect(result).toBe("waits");
  follow(99);
  await calm();
  expect(result).toBeUndefined();
});

it("lets a connected model follow outlines piece by piece, in the same track", async () => {
  const ring = (x: number) => ({
    rings: [
      [
        [x, 10],
        [x + 20, 10],
        [x + 20, 30],
      ],
    ],
  });
  const asked: unknown[] = [];
  // Every object moves by a pixel in each frame.
  const answer = async (_: string, { body }: { body: { prompt: Record<string, never> } }) => {
    const {
      box: from,
      frame,
      track_to,
    } = body.prompt as unknown as {
      box: number[];
      frame: number;
      track_to: number;
    };
    asked.push([frame, track_to, from[0]]);
    const keyframes = [frame, track_to].map((at) => ({
      frame: at,
      shape: ring(from[0]! + at - frame),
    }));
    return { data: { annotations: [{ kind: "polygon", data: { keyframes } }] } };
  };
  vi.mocked(http.POST).mockImplementation(answer as never);
  const { session, running, track } = open("m");
  const data = trackFrom(0, ring(0) as never);
  const id = session.add({ kind: "polygon", class_id: "car", data });
  await calm();
  expect(running.size).toBe(0);
  expect(asked).toEqual([
    [0, 30, 0],
    [30, 99, 30],
  ]);
  expect(track(id)).toMatchObject({
    keyframes: [
      { frame: 0 },
      { frame: 30, computed: "followed" },
      { frame: 99, computed: "followed", shape: ring(99) },
    ],
    end_frame: null,
  });
});
