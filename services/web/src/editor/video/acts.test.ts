import { expect, it, vi } from "vitest";
import type { Schemas } from "@/api/client";
import { MemoryServer } from "../memory";
import { EditorSession } from "../session";
import type { Label, Workspace } from "../types";
import { ACTS, addMoment, frameToJudge, here } from "./acts";
import type { Player } from "./player";
import { atFrame } from "./projection";

vi.hoisted(() => vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} }));

it("cuts a moment in two at the frame on screen, and joins moments again", () => {
  const classes = [{ id: "turn", name: "Turn", color: "#D55E00", kinds: ["segment"] }];
  const task = new MemoryServer().add(
    { id: "p" } as Schemas["ProjectDetail"],
    {
      task: { id: "t", state: "todo", round: 1 },
      project: { id: "p", name: "Street", instructions: "", workflow: {} },
      item: { id: "i", key: "a.mp4", modality: "video", content: null, width: 640, height: 360 },
      response_order: [],
      label_schema: { classes },
      work: { id: "a", stage: "annotate", state: "active", version: 0, active_ms: 0 },
      annotations: [],
      others: [],
      comments: [],
    } as unknown as Workspace,
  );
  const session = new EditorSession(task.workspace());
  const player = { at: 50, fps: 25, count: 100 } as Player;
  const times = () =>
    [...session.state.labels.values()].map((l) =>
      l.kind === "segment" ? [l.data.start_ms, l.data.end_ms] : [],
    );
  const press = (keys: string, frame = 50) => {
    const act = ACTS.find((a) => a.keys === keys)!;
    const at = here(session, player, frame);
    if (act.can(at)) act.run(at);
  };
  addMoment(session, player, "turn", 25, 74);
  press("t", 25); // where it begins there is nothing to cut
  expect(times()).toEqual([[1000, 3000]]);
  press("t");
  expect(times()).toEqual([
    [1000, 2000],
    [2000, 3000],
  ]);
  session.select(session.state.labels.keys());
  press("u");
  expect(times()).toEqual([[1000, 3000]]);
});

it("shows a reviewer the frame in which two people differ most", () => {
  const player = { at: 0, fps: 25, count: 200 } as Player;
  /** A box of a given width that is at x in some frames, and moves in between. */
  const track = (id: string, places: Record<number, [x: number, w: number]>) =>
    ({
      id,
      class_id: "car",
      kind: "bbox",
      data: {
        end_frame: null,
        keyframes: Object.entries(places).map(([frame, [x, w]]) => ({
          frame: Number(frame),
          shape: { x, y: 0, w, h: 10 },
          hidden: false,
          attributes: {},
        })),
      },
    }) as unknown as Label;
  const shown = (...labels: Label[]) => frameToJudge(labels, player, (f) => atFrame(f, new Map()));
  const one = track("one", { 0: [0, 20], 115: [100, 20], 199: [0, 20] });
  const other = track("other", { 0: [0, 20], 199: [0, 20] });
  expect(shown(one, other)).toBeGreaterThan(20); // one box has left the other
  const comes = track("comes", { 0: [0, 10], 138: [0, 60], 199: [0, 10] });
  expect(shown(comes, { ...comes, id: "same" })).toBe(138); // the same place: where it is largest
});
