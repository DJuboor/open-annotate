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

it("goes to what a review asks about, also when it was asked before there was a width", async () => {
  const { session } = await open();
  const tape = new Tape(session);
  tape.study({ start: 4000, end: 4100 });
  tape.resize(1000);
  expect(tape.shown).toEqual({ start: 3900, end: 4200 });
  expect(tape.player.now).toBe(4000);
});

/** Given two people who number the voices the other way round, and a review that asks about one. */
it("shows a version in the class that was given, and in my class only to compare", async () => {
  const turn = (id: string, class_id: string) =>
    ({
      ...{ id, class_id, kind: "segment", attributes: {}, source: "human" },
      data: { start_ms: 1000, end_ms: 2000 },
    }) as unknown as Label;
  const { session, tape } = await open([turn("mine", "ann")], {
    classes: [
      { id: "voices", name: "Voices", kinds: [], interchangeable: true },
      ...["ann", "bo"].map((id) => ({ id, name: id, kinds: ["segment"], parent: "voices" })),
    ],
  });
  const classOf = () => tape.compared()!.segments[0]!.label.class_id;
  session.store.setState({ ghosts: [turn("theirs", "bo")], ghostsOf: "Bo" });
  expect(classOf()).toBe("bo");
  session.store.setState({ comparing: "b" });
  expect(classOf()).toBe("ann");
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

/** Sentences, their words, the sounds that fill a word, and tones that are moments. */
const LANGUAGE = {
  classes: [
    { id: "sentence", name: "Sentence", color: "#0072B2", kinds: ["segment"] },
    { id: "word", name: "Word", color: "#E69F00", kinds: ["segment"], within: "sentence" },
    {
      id: "sound",
      name: "Sound",
      color: "#009E73",
      kinds: ["segment"],
      within: "word",
      fills: true,
    },
    {
      id: "tone",
      name: "Tone",
      color: "#D55E00",
      kinds: ["segment"],
      within: "word",
      moments: true,
    },
  ],
};
const sentence = (data: object) =>
  ({
    ...{ id: "s", class_id: "sentence", kind: "segment", attributes: {}, source: "human" },
    data: { start_ms: 1000, end_ms: 3000, ...data },
  }) as unknown as Label;
const timesOf = (tape: Tape, classId: string) =>
  tape.segments
    .filter((s) => s.label.class_id === classId)
    .map((s) => `${s.text} ${s.start}-${s.end}`);

it("makes words from a sentence at the times of a model, and sounds from a word, each as long", async () => {
  const words = [
    { start_ms: 1000, end_ms: 1400, text: "red" },
    { start_ms: 1600, end_ms: 2900, text: "car" },
  ];
  const { session, tape } = await open([sentence({ text: "Red car.", words })], LANGUAGE);
  session.select(["s"]);
  tape.makeLower();
  expect(timesOf(tape, "word")).toEqual(["Red 1000-1400", "car 1600-2900"]);
  expect(tape.selected[0]!.text).toBe("Red");
  tape.makeLower();
  expect(timesOf(tape, "sound")).toEqual(["R 1000-1133", "e 1133-1267", "d 1267-1400"]);
  // A word more in the sentence leaves the others where they are.
  tape.setText(tape.segments.find((s) => s.id === "s")!, "Red old car.");
  session.select(["s"]);
  tape.makeLower();
  expect(timesOf(tape, "word")).toHaveLength(3);
  expect(timesOf(tape, "word")[0]).toBe("Red 1000-1400");
  expect(timesOf(tape, "sound")).toHaveLength(3);
  // Where there is no time between two words, a new one shares that of the one before it.
  tape.setText(tape.segments.find((s) => s.id === "s")!, "Red old big car.");
  session.select(["s"]);
  tape.makeLower();
  expect(timesOf(tape, "word")).toEqual([
    ...["Red 1000-1400", "old 1400-1500", "big 1500-1600", "car 1600-2900"],
  ]);
});

it("moves the edges of a word with those of its sounds, divides and deletes them together", async () => {
  const { session, tape } = await open([sentence({ text: "no go" })], LANGUAGE);
  session.select(["s"]);
  tape.makeLower();
  expect(timesOf(tape, "word")).toEqual(["no 1000-2000", "go 2000-3000"]);
  tape.makeLower();
  tape.goToLayer(-1); // from the first sound to its word
  tape.nudge("end", 1);
  expect(timesOf(tape, "word")).toEqual(["no 1000-2001", "go 2001-3000"]);
  expect(timesOf(tape, "sound")).toEqual(["n 1000-1500", "o 1500-2001"]);
  session.select(["s"]);
  tape.player.seek(2100);
  tape.split(); // where a word ends, and not in one
  expect(timesOf(tape, "sentence")).toEqual(["no 1000-2001", "go 2001-3000"]);
  session.select(["s"]);
  tape.remove();
  expect(tape.segments.map((s) => s.text)).toEqual(["go", "go"]);
});

it("marks a moment where the playhead is", async () => {
  const { session, tape } = await open([], LANGUAGE);
  session.pickClass("tone");
  tape.player.seek(1234);
  tape.labelHere();
  tape.labelHere(); // once more is the same one
  expect(timesOf(tape, "tone")).toEqual([" 1234-1234"]);
  expect(tape.state.focus?.id).toBe(tape.segments[0]!.id);
});

it("goes on to give words equal shares where all have them, and takes along what lies in them", async () => {
  const at = (id: string, class_id: string, start_ms: number, end_ms: number) =>
    ({
      ...{ id, class_id, kind: "segment", attributes: {}, source: "model" },
      data: { start_ms, end_ms, text: id },
    }) as unknown as Label;
  const given = [
    sentence({ text: "anja me" }),
    ...[at("anja", "word", 1000, 2000), at("me", "word", 2000, 3000)],
    ...[at("m", "sound", 2000, 2500), at("e", "sound", 2500, 3000)],
  ];
  const { session, tape } = await open(given, LANGUAGE);
  tape.setText(tape.segments.find((s) => s.id === "s")!, "anja bo ho me");
  session.select(["s"]);
  tape.makeLower();
  expect(timesOf(tape, "word")).toEqual([
    ...["anja 1000-1500", "bo 1500-2000", "ho 2000-2500", "me 2500-3000"],
  ]);
  expect(timesOf(tape, "sound")).toEqual(["m 2500-2750", "e 2750-3000"]);
});

it("gives what a model heard the height of the box that is drawn over it, and the next is new", async () => {
  const heard = {
    ...{ id: "l1", class_id: "owl", kind: "segment", attributes: {}, source: "model" },
    data: { start_ms: 1000, end_ms: 6000 },
  } as unknown as Label;
  const of = (id: string) => ({ id, name: id, color: "#D55E00", kinds: ["segment"], bands: true });
  const { session, tape, said } = await open([heard], { classes: [of("wren"), of("owl")] });
  const band = { low: 300, high: 900 };
  tape.add({ start: 8000, end: 9000, band }, "owl"); // nothing is selected
  expect(said()).toEqual(["owl 1000-6000", "owl 8000-9000"]);
  session.select(["l1"]);
  tape.add({ start: 1500, end: 2500, band }, "owl");
  expect(said()).toEqual(["owl 1500-2500", "owl 8000-9000"]);
  expect(tape.segments[0]!.band).toEqual(band);
  expect(isSuggestion(tape.segments[0]!.label)).toBe(false);
  tape.add({ start: 4000, end: 5000, band }); // the other call that the model heard there
  expect(said()).toEqual(["owl 1500-2500", "owl 4000-5000", "owl 8000-9000"]);
});

/** Given own work up to the middle, checking begins behind it and then takes what is left before. */
it("goes from one suggestion to the next, and selects nothing when all are checked", async () => {
  const says = (id: string, start_ms: number, source: string) =>
    ({
      ...{ id, class_id: "ann", kind: "segment", attributes: {}, source },
      data: { start_ms, end_ms: start_ms + 900, text: id },
    }) as unknown as Label;
  const given = [says("a", 0, "model"), says("own", 1000, "human"), says("b", 2000, "model")];
  const { session, tape } = await open(given);
  const chosen = () => tape.selected.map((s) => s.id);
  tape.enter();
  expect(chosen()).toEqual(["b"]);
  tape.finish();
  expect(chosen()).toEqual(["a"]);
  tape.finish();
  expect(chosen()).toEqual([]);
  expect([...session.state.labels.values()].some(isSuggestion)).toBe(false);
});
