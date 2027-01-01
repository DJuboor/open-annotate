import { beforeEach, expect, it, vi } from "vitest";
import type { Schemas } from "@/api/client";
import { MemoryServer } from "../memory";
import { missing } from "../required";
import { EditorSession } from "../session";
import { isSuggestion, type Label, type Workspace } from "../types";
import { Tape } from "./tape";
import { Wave } from "./wave";

vi.mock("@/lib/theme", () => ({ cssColor: () => "#888888" }));

beforeEach(() => {
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} }); // biome-ignore format: a stand-in
  const nothing = new Proxy({}, { get: () => () => ({ width: 0 }), set: () => true });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(nothing as never);
  Object.assign(HTMLElement.prototype, { setPointerCapture() {} });
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "play").mockReset().mockResolvedValue();
});

/** Ten seconds of two people and a door, 100 pixels a second. What people say is written down. */
async function open(given: Label[] = [], schema = {}) {
  const of = (id: string, name: string) => ({ id, name, color: "#D55E00", kinds: ["segment"] });
  const task = new MemoryServer().add(
    { id: "p" } as Schemas["ProjectDetail"],
    {
      task: { id: "t", state: "todo", round: 1 },
      project: { id: "p", name: "Calls", instructions: "", workflow: {} },
      item: { id: "i", key: "a.wav", modality: "audio", content: null, duration_ms: 10_000 },
      response_order: [],
      former_parts: [],
      label_schema: {
        classes: [of("ann", "Speaker 1"), of("bo", "Speaker 2"), of("door", "Door")],
        ...schema,
      },
      work: { id: "a", stage: "annotate", state: "active", version: 0, active_ms: 0 },
      annotations: given,
      others: [],
      comments: [],
    } as unknown as Workspace,
  );
  const session = new EditorSession(task.workspace());
  const tape = new Tape(session);
  const [box, host] = [document.createElement("div"), document.createElement("div")];
  box.append(host);
  document.body.append(box);
  new Wave(host, tape, box, true);
  tape.resize(1000);
  const drag = async (from: number, to: number) => {
    for (const [
      kind,
      clientX,
    ] of [["pointerdown", from], ["pointermove", to], ["pointerup", to]] as const) // biome-ignore format: three in a row
      host.dispatchEvent(
        new PointerEvent(kind, { clientX, clientY: 60, button: 0, bubbles: true }),
      );
    await new Promise((done) => requestAnimationFrame(() => setTimeout(done)));
  };
  const said = () => tape.segments.map((s) => `${s.label.class_id} ${s.start}-${s.end}`);
  return { session, tape, drag, said };
}

it("keeps as many parts in sight when the instructions beside them are closed", async () => {
  const { tape } = await open([], { part_ms: 2000 });
  tape.show(0, 1000 / 4000); // two of five parts
  tape.resize(1600);
  expect(tape.width / tape.view.scale).toBeCloseTo(4000);
});

it("plays a segment that was drawn, with the caret in its text, only where there is one", async () => {
  const { session, tape, drag, said } = await open();
  await drag(100, 200);
  expect(tape.state.focus?.id).toBe(tape.segments[0]!.id);
  session.pickClass("bo"); // as with Control while typing: it is about this segment
  expect(said()).toEqual(["bo 1000-2000"]);
  tape.set({ focus: null });
  session.select([]);
  session.pickClass("door");
  await drag(300, 400);
  expect(tape.state.focus).toBeNull();
  expect(HTMLMediaElement.prototype.play).toHaveBeenCalledOnce();
  session.pickClass("ann"); // for the next one
  expect(said()).toEqual(["bo 1000-2000", "door 3000-4000"]);
});

it("goes on after the last segment of somebody who comes back", async () => {
  const label = {
    ...{
      id: "l1",
      class_id: "ann",
      kind: "segment",
      attributes: {},
      source: "human",
      edited: false,
    },
    data: { start_ms: 2000, end_ms: 4000, text: "hello" },
  } as unknown as Label;
  const { tape } = await open([label]);
  expect(tape.player.now).toBe(4000);
});

it("joins what one person says, past what somebody else says in between", async () => {
  const says = (id: string, class_id: string, start_ms: number, end_ms: number) =>
    ({
      id,
      class_id,
      kind: "segment",
      data: { start_ms, end_ms, text: id },
      attributes: {},
    }) as Label;
  const given = [
    says("one", "ann", 0, 900),
    says("two", "bo", 800, 1200),
    says("three", "ann", 1300, 2000),
  ];
  const { session, tape, said } = await open(given);
  session.select(["one"]);
  tape.join();
  expect(said()).toEqual(["ann 0-2000", "bo 800-1200"]);
  expect(tape.segments[0]!.text).toBe("one three");
  tape.join(); // nothing else is by the same person
  expect(said()).toEqual(["ann 0-2000", "bo 800-1200"]);
});

it("gives a voice to somebody everywhere, and says who is still unknown", async () => {
  const heard = (id: string, voice: number, start_ms: number) =>
    ({
      id,
      class_id: "",
      kind: "segment",
      data: { start_ms, end_ms: start_ms + 500, text: id, voice },
      attributes: {},
      source: "model",
    }) as unknown as Label;
  const { session, tape, said } = await open([
    heard("one", 1, 0),
    heard("two", 2, 1000),
    heard("three", 1, 2000),
  ]);
  const left = () => {
    const { labels, workspace } = session.state;
    return missing(workspace.label_schema, null, labels).map((p) => p.message);
  };
  expect(tape.nameOf(tape.segments[1]!)).toBe("Voice 2");
  expect(left()).toEqual(Array(3).fill("Say who speaks here"));
  tape.nameVoice(tape.segments[2]!, "bo");
  expect(said()).toEqual(["bo 0-500", " 1000-1500", "bo 2000-2500"]);
  expect(left()).toHaveLength(1);
  expect(tape.segments.every((s) => isSuggestion(s.label))).toBe(true); // nobody read the words
  // Whoever it turns out to be, a segment stays at the microphone that heard the voice.
  const sounds = [[0, 2000], [1000]].map((starts) => ({
    sounds: starts.map((start) => ({ start, end: start + 500 })),
    columns() {},
  }));
  Object.assign(tape.state, { channels: sounds });
  session.reclass(["two"], "bo");
  expect(tape.segments.map((s) => tape.channelOfSegment(s))).toEqual([0, 1, 0]);
  session.undo();
  session.undo();
  expect(said().filter((s) => s.startsWith("bo"))).toEqual([]);
});

it("keeps the time of words while somebody types, divides them, and joins them again", async () => {
  const words = [
    { start_ms: 1000, end_ms: 1200, text: "a" },
    { start_ms: 1300, end_ms: 1900, text: "rad", confidence: 0.3 },
    { start_ms: 2100, end_ms: 2900, text: "car" },
  ];
  const label = {
    ...{ id: "l1", class_id: "ann", kind: "segment", attributes: {} },
    data: { start_ms: 1000, end_ms: 3000, text: "a rad car", words },
  } as unknown as Label;
  const { session, tape } = await open([label]);
  const timed = () =>
    tape.segments.map((s) => s.label.data.words?.map((w) => `${w.text} ${w.start_ms}`));
  // Letter by letter, also with a moment in which the word is gone.
  for (const text of ["a r car", "a  car", "a r car", "a re car", "a red car"])
    tape.setText(tape.segments[0]!, text);
  expect(timed()).toEqual([["a 1000", "red 1300", "car 2100"]]);
  session.select(["l1"]);
  tape.player.seek(2000);
  tape.split();
  expect(tape.segments.map((s) => [s.start, s.end, s.text])).toEqual([
    [1000, 2000, "a red"],
    [2000, 3000, "car"],
  ]);
  expect(timed()).toEqual([["a 1000", "red 1300"], ["car 2100"]]);
  session.select(["l1"]);
  tape.join();
  expect(timed()).toEqual([["a 1000", "red 1300", "car 2100"]]);
});
