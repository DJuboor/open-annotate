import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { Schemas } from "@/api/client";
import { MemoryServer } from "../memory";
import { EditorSession } from "../session";
import type { Label, Workspace } from "../types";
import { Canvas } from "./canvas";
import { nextBegins } from "./cut";
import { Plot } from "./plot";

vi.mock("@/lib/theme", () => ({ cssColor: () => "#888888" }));

beforeEach(() => {
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} }); // biome-ignore format: a stand-in
  const nothing = new Proxy({}, { get: () => () => ({ width: 0 }), set: () => true });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(nothing as never);
  Object.assign(HTMLElement.prototype, { setPointerCapture() {} });
});

/** The copy of a recording with one channel and a sample every 10 ms, as the server writes it. */
function recording(values: number[]): ArrayBuffer {
  const count = values.length;
  const header = JSON.stringify({
    axis: { kind: "time", start: 0, ms: 1000, utc: false },
    length: count * 10,
    clocks: [{ count, step: 10, gap: null, levels: [{ at: 0, count, block: count }] }],
    channels: [
      { name: "ecg", unit: "mV", clock: 0, offset: 0, low: -1, high: 1, typical: [-1, 1] },
    ],
  }).padEnd(1000 - 8);
  const bytes = new ArrayBuffer(1000 + 4 * count);
  new Uint8Array(bytes).set(new TextEncoder().encode(`OATS____${header}`));
  new DataView(bytes).setUint32(4, 1000 - 8, true);
  new Float32Array(bytes, 1000).set(values);
  return bytes;
}

/** Ten seconds on a drawing of 1,000 x 200 pixels, with the names of the labels above it. */
async function open(
  schema: object = {},
  values: number[] = Array(1000).fill(0),
  given: Label[] = [],
) {
  const of = (id: string, more = {}) => ({
    id,
    name: id,
    color: "#D55E00",
    kinds: ["segment"],
    ...more,
  });
  vi.stubGlobal("fetch", async () => new Response(recording(values)));
  const task = new MemoryServer().add(
    { id: "p" } as Schemas["ProjectDetail"],
    {
      task: { id: "t", state: "todo", round: 1 },
      project: { id: "p", name: "Nights", instructions: "", workflow: {} },
      item: { id: "i", key: "a.edf", modality: "series", content: null, url: "http://x/copy" },
      response_order: [],
      label_schema: { classes: [of("wake"), of("rem"), of("beat", { moments: true })], ...schema },
      work: { id: "a", stage: "annotate", state: "active", version: 0, active_ms: 0 },
      annotations: given,
      others: [],
      comments: [],
    } as unknown as Workspace,
  );
  const session = new EditorSession(task.workspace());
  const plot = new Plot(session);
  onTestFinished(() => plot.destroy()); // or it still draws after the test
  await vi.waitFor(() => expect(plot.copy).not.toBeNull());
  const [host, box] = [document.createElement("div"), document.createElement("div")];
  Object.defineProperties(box, { clientHeight: { value: 200 } });
  host.append(box);
  document.body.append(host);
  new Canvas(host, box, plot, 0, false, () => {});
  plot.resize(1000);
  plot.showAll();
  const frame = () => new Promise((done) => requestAnimationFrame(() => setTimeout(done)));
  await frame();
  const send = (kind: string, [clientX, clientY]: [number, number], more = {}) =>
    host.dispatchEvent(
      new PointerEvent(kind, { clientX, clientY, button: 0, bubbles: true, ...more }),
    );
  /** Below the ruler and one row of labels there are 200 pixels for the channel. */
  const drag = async (from: number, to: number, y = 150, more = {}) => {
    await frame();
    send("pointerdown", [from, y], more);
    if (to !== from) send("pointermove", [to, y], more);
    send("pointerup", [to, y], more);
    await frame();
  };
  const said = () =>
    plot.segments.map((s) => `${s.label.class_id} ${s.start / 1000}-${s.end / 1000}`);
  return { session, plot, drag, said, frame };
}

it("goes to what a review asks about, also when it was asked before the recording was there", async () => {
  const { session } = await open();
  const plot = new Plot(session);
  onTestFinished(() => plot.destroy());
  plot.study({ start: 4000, end: 4100 });
  plot.resize(1000);
  await vi.waitFor(() => expect(plot.copy).not.toBeNull());
  expect(plot.now).toBe(4000);
  expect(plot.shown.start).toBeLessThanOrEqual(4000);
  expect(plot.shown.end).toBeGreaterThanOrEqual(4100);
});

it("gives the class of a digit to the next stretch, and to one that somebody selects", async () => {
  const { session, drag, said } = await open();
  session.pickClass("rem");
  await drag(100, 200);
  session.pickClass("wake");
  expect(said()).toEqual(["rem 1-2"]);
  await drag(400, 500);
  expect(said()).toEqual(["rem 1-2", "wake 4-5"]);
  await drag(150, 150); // a click selects it
  session.pickClass("wake");
  expect(said()).toEqual(["wake 1-2", "wake 4-5"]);
});

it("starts a new stretch where one ends, and moves an edge from inside", async () => {
  const { drag, said } = await open();
  await drag(100, 200);
  await drag(203, 300);
  expect(said()).toEqual(["wake 1-2", "wake 2-3"]);
  await drag(298, 350);
  expect(said()).toEqual(["wake 1-2", "wake 2-3.5"]);
});

it("moves the cursor on from what is shown, not from where it was before", async () => {
  const { plot } = await open();
  plot.show(6000, 1); // one second of ten
  plot.skip(1, "view");
  expect(plot.now).toBeCloseTo(6050);
  plot.show(2000, 1);
  plot.skip(-1, "view");
  expect(plot.now).toBeCloseTo(2950);
});

it("marks the tip that somebody points at, also from its foot", async () => {
  // A dip that goes down farther than the peak right after it goes up, then a beat with noise.
  const values = Array(1000).fill(0);
  [values[500], values[508]] = [-0.9, 0.6];
  [values[800], values[803], values[805]] = [0.8, -0.05, 0.03];
  const { session, plot, drag, said } = await open({}, values);
  session.pickClass("beat");
  const height = (value: number) => 46 + 100 - value * 95; // the middle of the lane is zero
  await drag(505, 505, height(0.6));
  await drag(501, 501, height(-0.9));
  await drag(802, 802, height(-0.02));
  expect(said()).toEqual(["beat 5-5", "beat 5.08-5.08", "beat 8-8"]);
  expect(plot.peakNear(5050, 60, () => 100)).toBe(5000); // beside the line, the farthest one
});

it("labels a night in half minutes: a digit for each, or up to the next change", async () => {
  const minutes = Array(5 * 6000).fill(0); // ten parts
  const { session, plot, drag, said, frame } = await open({ part_ms: 30_000 }, minutes);
  expect(plot.parts!.opening).toBe(30_000);
  plot.show(7000, 1 / 31); // moved and zoomed to somewhere in between
  expect(plot.shown).toEqual({ start: 0, end: 30_000 });
  for (const width of [1600, 1000]) {
    plot.resize(width); // the instructions beside it are closed, and opened again
    expect(plot.span).toBeCloseTo(30_000);
  }
  session.pickClass("wake");
  session.pickClass("wake");
  expect(said()).toEqual(["wake 0-60"]);
  expect(plot.shown.start).toBe(60_000);
  plot.showAll();
  plot.parts!.label("rem", true); // to the end of what is shown
  expect(said()).toEqual(["wake 0-60", "rem 60-300"]);
  await drag(420, 580); // from the fifth part to the sixth
  expect(plot.parts!.marked).toEqual({ start: 120_000, end: 180_000 });
  session.pickClass("wake");
  expect(said()).toEqual(["wake 0-60", "rem 60-120", "wake 120-180", "rem 180-300"]);
  await drag(250, 250);
  plot.parts!.label("wake", true); // to the next change, which is the same class
  expect(said()).toEqual(["wake 0-180", "rem 180-300"]);
  session.undo();
  expect(said()).toHaveLength(4);
  plot.zoom(1.1);
  await frame();
  expect(plot.span % 30_000).toBeCloseTo(0);
});

const NIGHT = {
  classes: [
    { id: "wake", name: "Wake", color: "#D55E00", kinds: ["segment"], part_ms: 1000 },
    { id: "n2", name: "N2", color: "#0072B2", kinds: ["segment"], part_ms: 1000 },
    { id: "arousal", name: "Arousal", color: "#8585F2", kinds: ["segment"] },
    { id: "apnea", name: "Apnea", color: "#660000", kinds: ["segment"] },
  ],
};

it("marks what happens in between with the key of its class under the pointer", async () => {
  const { session, plot, drag, said, frame } = await open(NIGHT);
  plot.set({ snap: false });
  session.pickClass("wake");
  expect(plot.parts!.marked.start).toBe(1000);
  const press = async (classId: string, at: number | null) => {
    plot.pointer = at;
    session.pickClass(classId);
    await frame();
  };
  await press("arousal", 1300);
  await press("n2", 1700); // the part that is marked, while the arousal goes on
  await press("arousal", 2500);
  expect(said()).toEqual(["wake 0-1", "n2 1-2", "arousal 1.3-2.5"]);
  expect(plot.parts!.marked.start).toBe(2000);
  await press("wake", 2500); // the arousal stays what it is
  await press("arousal", 3200);
  await press("apnea", 3400); // ends the one before
  await drag(360, 360); // so does a click
  expect(said().slice(3)).toEqual(["wake 2-3", "arousal 3.2-3.4", "apnea 3.4-3.6"]);
  await press("arousal", null); // away from the recording it is for the next one only
  expect(plot.state.draft).toBeNull();
  await drag(500, 620);
  expect(said().at(-1)).toBe("arousal 5-6.2");
  expect(plot.unlabeled).toHaveLength(7); // an arousal is no stage
});

it("does not make a stage of a selected event, and moves the edges of an event only", async () => {
  const { session, plot, drag, said } = await open(NIGHT);
  session.pickClass("wake");
  session.pickClass("arousal");
  await drag(300, 420);
  const [, event] = plot.segments;
  session.select([event!.id]);
  session.pickClass("n2");
  expect(said()).toEqual(["wake 0-1", "n2 1-2", "arousal 3-4.2"]);
  session.select([event!.id]);
  await drag(419, 480);
  session.select([plot.segments[0]!.id]);
  plot.pointer = null;
  session.pickClass("arousal");
  expect(said()).toEqual(["wake 0-1", "n2 1-2", "arousal 3-4.8"]);
});

it("measures between two clicks, and walks on by what it measured", async () => {
  const values = Array(1000).fill(0);
  [values[100], values[180]] = [0.5, 0.9];
  const { plot, drag, said } = await open({}, values);
  plot.toggleCaliper();
  const height = (value: number) => 46 + 100 - value * 95;
  await drag(101, 101, height(0.5));
  await drag(181, 181, height(0.9));
  expect(plot.measured).toMatchObject({ start: 1000, end: 1800 });
  expect(plot.measured!.text).toBe("800 ms, 75 /min, 0.400 mV");
  plot.walk(1);
  expect(plot.measured).toMatchObject({ start: 1800, end: 2600 });
  expect(said()).toEqual([]);
  plot.toggleCaliper();
  expect(plot.measured).toBeNull();
});

it("marks a moment where it happens, also between labels of whole parts", async () => {
  const { session, plot, drag, said } = await open({ part_ms: 1000 });
  plot.set({ snap: false });
  session.pickClass("beat");
  expect(said()).toEqual([]);
  await drag(250, 250);
  session.pickClass("rem");
  expect(said()).toEqual(["rem 0-1", "beat 2.5-2.5"]);
});

it("selects all labels, and goes on after the last one of somebody who comes back", async () => {
  const label = (n: number, source = "human") =>
    ({
      id: `l${n}`,
      class_id: "wake",
      kind: "segment",
      data: { start_ms: n * 1000, end_ms: n * 1000 + 500 },
      attributes: {},
      source,
      edited: false,
    }) as unknown as Label;
  const { session, plot } = await open({}, undefined, [label(1), label(3), label(7, "model")]);
  expect(plot.now).toBe(3500);
  plot.selectAll();
  expect([...session.state.selected]).toEqual(["l1", "l3", "l7"]);
});

it("cuts a recording into steps with one key each, without gaps", async () => {
  const { session, plot, said } = await open();
  for (const [at, name] of [
    [200, "reach"],
    [3000, "grasp"],
    [5000, "lift"],
  ] as const) {
    // biome-ignore format: a table
    plot.seek(at);
    const id = nextBegins(plot)!;
    const { data } = session.state.labels.get(id) as Extract<Label, { kind: "segment" }>;
    session.update(id, { data: { ...data, text: name } });
  }
  expect(said()).toEqual(["wake 0-3", "wake 3-5", "wake 5-10"]);
  expect(plot.segments.map((s) => s.text)).toEqual(["reach", "grasp", "lift"]);
  plot.seek(4000);
  nextBegins(plot);
  expect(said()).toEqual(["wake 0-3", "wake 3-4", "wake 4-5", "wake 5-10"]);
  session.undo();
  expect(said()).toEqual(["wake 0-3", "wake 3-5", "wake 5-10"]);
});

it("offers to split and to join only where that does something", async () => {
  const { session, plot, drag } = await open();
  session.pickClass("rem");
  await drag(100, 300);
  await drag(500, 600);
  expect(plot.joined).toEqual([]); // it is the last of its class
  const first = plot.segments[0]!.id;
  session.select([first]);
  plot.lookAt(first);
  expect([plot.now, plot.canSplit, plot.joined.length]).toEqual([1000, false, 2]);
  plot.now = 2000;
  expect(plot.canSplit).toBe(true);
});

it("moves the edge that two stretches share as one, and only one of them with Alt", async () => {
  const { session, plot, drag, said } = await open();
  await drag(100, 200);
  await drag(203, 300);
  expect(said()).toEqual(["wake 1-2", "wake 2-3"]);
  await drag(202, 150); // the start of the second, which is selected
  expect(said()).toEqual(["wake 1-1.5", "wake 1.5-3"]);
  await drag(152, 40); // what touches it never goes away
  expect(said()).toEqual(["wake 1-1.01", "wake 1.01-3"]);
  session.undo();
  plot.nudge("start", 10);
  expect(said()).toEqual(["wake 1-1.6", "wake 1.6-3"]);
  await drag(162, 200, 150, { altKey: true });
  expect(said()).toEqual(["wake 1-1.6", "wake 2-3"]);
});
