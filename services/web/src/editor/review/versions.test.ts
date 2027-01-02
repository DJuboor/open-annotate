import { describe, expect, it } from "vitest";
import type { Draft } from "../session";
import { type Label, type Labels, newId, type Workspace } from "../types";
import { type Dispute, Versions } from "./versions";

const SCHEMA = {
  part_ms: 1000,
  classes: [
    {
      id: "person",
      name: "Person",
      kinds: ["span", "segment"],
      part_ms: 0,
      attributes: [
        { id: "role", name: "Role", type: "select", options: [{ id: "chair", name: "Chair" }] },
        {
          id: "since",
          name: "Since",
          type: "number",
          show_if: { field: "role", any_of: ["chair"] },
        },
      ],
    },
    { id: "place", name: "Place", kinds: ["span"] },
    { id: "sleep", name: "Asleep", kinds: ["segment"] },
    { id: "wake", name: "Awake", kinds: ["segment"] },
  ],
  relations: [
    { id: "same_as", name: "same as", means: "same", source: ["person"], target: ["person"] },
    { id: "next", name: "then", means: "order" },
    { id: "born_in", name: "born in" },
    { id: "died_in", name: "died in" },
  ],
  questions: [
    { id: "topic", title: "Topic?", type: "select", options: [{ id: "war", name: "War" }] },
    { id: "where", title: "Where?", type: "text", show_if: { field: "topic", any_of: ["war"] } },
    { id: "night", title: "Night?", type: "boolean" },
  ],
};
const [ANN, BO] = [newId(), newId()];

const made = (class_id: string, kind: string, data: object, attributes = {}): Label =>
  ({ id: newId(), class_id, kind, data, attributes, source: "human", edited: false }) as never;
const words = (class_id: string, start: number, attributes = {}) =>
  made(class_id, "span", { start, end: start + 3 }, attributes);
const speech = (start_ms: number, end_ms: number, text: string) =>
  made("person", "segment", { start_ms, end_ms, text });
const link = (class_id: string, source: Label, target: Label) =>
  made(class_id, "relation", { source: source.id, target: target.id });
const says = (question: string, value: unknown) => made(question, "answer", { value });

/** What Ann and Bo labeled, and a review that starts from the labels of Ann. */
function open(ann: Label[], bo: Label[], about: string, [first, second]: unknown[], more = {}) {
  const others = [
    { assignment_id: ANN, annotations: ann, stage: "annotate" },
    { assignment_id: BO, annotations: bo, stage: "annotate" },
  ];
  const workspace = { label_schema: SCHEMA, others, annotations: ann, work: { based_on: ANN }, item: { frame_count: 100 } }; // biome-ignore format: one line
  const versions = new Versions(workspace as unknown as Workspace, null);
  const dispute = {
    about,
    said: [
      { by: [ANN], value: first },
      { by: [BO], value: second },
    ],
    class_id: null,
    name: null,
    target: null,
    labels: {},
    joins: [],
    links: [],
    time_ms: null,
    ...more,
  } as unknown as Dispute;
  const labels = new Map(ann.map((l) => [l.id, l]));
  /** Takes what one of them said, and returns the labels then. */
  const take = (index: number): Labels => {
    const draft: Draft = {
      get: (id) => labels.get(id),
      put: (label) => void labels.set(label.id, label),
      remove: (id) => void labels.delete(id),
    };
    versions.take(dispute, dispute.said[index]!, new Map(labels), draft);
    return labels;
  };
  return { labels, take, now: () => versions.now(dispute, new Map(labels)), versions, dispute };
}
const of = (one: Label, other: Label) => ({ labels: { [ANN]: [one.id], [BO]: [other.id] } });
const linksIn = (labels: Labels) =>
  [...labels.values()].flatMap((l) =>
    l.kind === "relation" ? [`${l.class_id} ${l.data.source} ${l.data.target}`] : [],
  );

describe("what people said differently", () => {
  it("knows whose labels somebody looks at, although others share a suggestion with them", () => {
    const [suggested, mine] = [words("person", 0), words("place", 9)];
    const others = [
      { assignment_id: ANN, annotations: [suggested], stage: "annotate" },
      { assignment_id: BO, annotations: [suggested, mine], stage: "annotate" },
    ];
    const workspace = { label_schema: SCHEMA, others, annotations: [suggested, mine], work: null };
    const versions = new Versions(workspace as unknown as Workspace, null);
    const labels = new Map([suggested, mine].map((l) => [l.id, l]));
    expect(versions.here({ [BO]: [mine.id] }, labels)).toEqual([mine]);
  });

  it("brings a thing in with what it was joined to, and takes it away", () => {
    const [ada, london] = [words("person", 0), words("place", 9)];
    const [adaOfBo, londonOfBo] = [words("person", 0), words("place", 9)];
    const { take, now, labels } = open(
      [ada],
      [adaOfBo, londonOfBo, link("born_in", adaOfBo, londonOfBo)],
      "there",
      [null, "place"],
      {
        class_id: "place",
        labels: { [BO]: [londonOfBo.id] },
        links: [
          {
            by: [BO],
            class_id: "born_in",
            source: { [ANN]: [ada.id], [BO]: [adaOfBo.id] },
            target: { [BO]: [londonOfBo.id] },
          },
        ],
      },
    );
    expect(now()).toBe(0);
    take(1);
    const added = [...labels.values()].find((l) => l.class_id === "place")!;
    expect(added).toMatchObject({ kind: "span", data: london.data });
    expect(linksIn(labels)).toEqual([`born_in ${ada.id} ${added.id}`]);
    expect(now()).toBe(1);
    take(0);
    expect(labels.has(added.id)).toBe(false);
  });

  it("gives another class what belongs to it, and drops what does not", () => {
    const ada = words("place", 0, { size: 3 });
    const adaOfBo = words("person", 0, { role: "chair", since: 1843 });
    const { take, now, labels } = open([ada], [adaOfBo], "class", ["place", "person"], of(ada, adaOfBo)); // biome-ignore format: one line
    expect(now()).toBe(0);
    expect(take(1).get(ada.id)).toMatchObject({
      class_id: "person",
      attributes: { role: "chair", since: 1843 },
    });
    expect(now()).toBe(1);
    labels.set(ada.id, { ...ada, class_id: "sleep" } as Label);
    expect(now(), "neither of them").toBe(-1);
  });

  it("takes one value, and with it what is asked only because of it", () => {
    const [ada, adaOfBo] = [words("person", 0), words("person", 0, { role: "chair", since: 1843 })];
    const about = { class_id: "person", name: "role", ...of(ada, adaOfBo) };
    const { take, now, labels } = open([ada], [adaOfBo], "attribute", [null, "chair"], about);
    expect(now()).toBe(0);
    expect(take(1).get(ada.id)?.attributes).toEqual({ role: "chair", since: 1843 });
    labels.set(ada.id, { ...ada, class_id: "place" } as Label);
    expect(now(), "places have no role").toBeNull();
  });

  it("writes what somebody heard, and keeps when it was said", () => {
    const [one, two] = [speech(0, 900, "I sea"), speech(0, 950, "I see ")];
    const { take, now } = open([one], [two], "words", ["I sea", "I see"], of(one, two));
    expect(now()).toBe(0);
    expect(take(1).get(one.id)?.data).toMatchObject({ end_ms: 900, text: "I see " });
    expect(now()).toBe(1);
  });

  it("puts a label where somebody else had it, and keeps what is said about it", () => {
    const [one, two] = [speech(0, 900, "I see"), speech(0, 1500, "I sea")];
    const { take, now, labels } = open([one], [two], "place", [null, null], of(one, two));
    expect(take(1).get(one.id)?.data).toMatchObject({ end_ms: 1500, text: "I see" });
    expect(now()).toBe(1);
    labels.set(one.id, speech(0, 1200, "I see"));
    expect(now()).toBe(-1);
  });

  it("joins two things in another way, or not at all", () => {
    const [ada, london] = [words("person", 0), words("place", 9)];
    const [adaOfBo, londonOfBo] = [words("person", 0), words("place", 9)];
    const ends = [of(ada, adaOfBo).labels, of(london, londonOfBo).labels];
    const born = link("born_in", ada, london);
    const { take, now, labels } = open([ada, london, born], [adaOfBo, londonOfBo], "relation", ["born_in", null], { class_id: "born_in", joins: ends }); // biome-ignore format: one line
    expect(now()).toBe(0);
    expect(linksIn(take(1))).toEqual([]);
    expect(now()).toBe(1);
    expect(linksIn(take(0))).toEqual([`born_in ${ada.id} ${london.id}`]);
    labels.delete(london.id);
    expect(now(), "nothing to join").toBeNull();
  });

  it("makes two mentions the same thing, and two things again", () => {
    const [ada, she] = [words("person", 0), words("person", 9)];
    const [adaOfBo, sheOfBo] = [words("person", 0), words("person", 9)];
    const ends = [of(ada, adaOfBo).labels, of(she, sheOfBo).labels];
    const { take, now } = open([ada, she], [adaOfBo, sheOfBo], "relation", [null, "same_as"], { class_id: "same_as", joins: ends }); // biome-ignore format: one line
    expect(now()).toBe(0);
    take(1);
    expect(now()).toBe(1);
    take(0);
    expect(now()).toBe(0);
  });

  it("puts things into the order of somebody else, and what only is here after its neighbor", () => {
    const [a, b, c, mine] = [0, 10, 20, 15].map((at) => words("place", at)) as [Label, Label, Label, Label]; // biome-ignore format: one line
    const [a2, b2, c2] = [0, 10, 20].map((at) => words("place", at)) as [Label, Label, Label];
    const here = [a, b, c, mine, link("next", a, b), link("next", b, mine), link("next", mine, c)];
    const there = [a2, b2, c2, link("next", c2, a2), link("next", a2, b2)];
    const { take, now, labels, versions, dispute } = open(here, there, "order", [null, null], {
      class_id: "next",
      labels: { [ANN]: [a.id, b.id, c.id], [BO]: [a2.id, b2.id, c2.id] },
    });
    expect(now()).toBe(0);
    expect([...versions.steps(dispute, labels)]).toEqual([[a.id, [1, 2]], [b.id, [2, 3]], [c.id, [4, 1]], [mine.id, [3, 4]]]); // biome-ignore format: one line
    expect(linksIn(take(1)).sort()).toEqual(
      [[c, a], [a, b], [b, mine]].map(([x, y]) => `next ${x!.id} ${y!.id}`).sort(), // biome-ignore format: one line
    );
    expect(now()).toBe(1);
  });

  it("numbers of a long order only what follows something else", () => {
    const here = Array.from({ length: 12 }, (_, at) => words("place", at * 10));
    const there = here.map(({ data }) => made("place", "span", data));
    const inRow = (all: Label[]) => all.slice(1).map((label, i) => link("next", all[i]!, label));
    const moved = [...there.slice(1), there[0]!];
    const { versions, dispute, labels } = open(
      [...here, ...inRow(here)],
      [...there, ...inRow(moved)],
      "order",
      [null, null],
      {
        // biome-ignore format: one line
        class_id: "next",
        labels: { [ANN]: here.map((l) => l.id), [BO]: there.map((l) => l.id) },
      },
    );
    const steps = [...versions.steps(dispute, labels)];
    expect(steps).toEqual([[here[0]!.id, [1, 12]], [here[1]!.id, [2, 1]]]); // biome-ignore format: one line
  });

  it("compares only the times of two tracks where these are what is asked", () => {
    const followed = (x: number, end_frame: number) =>
      made("place", "bbox", { keyframes: [{ frame: 5, shape: { x, y: 0, w: 10, h: 10 } }], end_frame }); // biome-ignore format: one line
    const [mine, theirs] = [followed(0, 40), followed(1, 80)];
    const { now, labels } = open([mine], [theirs], "place", [null, null], { name: "when", ...of(mine, theirs) }); // biome-ignore format: one line
    expect(now()).toBe(0);
    labels.set(mine.id, { ...mine, data: followed(3, 80).data } as Label);
    expect(now()).toBe(1);
    labels.set(mine.id, { ...mine, data: followed(3, 60).data } as Label);
    expect(now()).toBe(-1);
  });

  it("paints a part of a recording", () => {
    const asleep = made("sleep", "segment", { start_ms: 0, end_ms: 4000 });
    const { take, now, labels } = open([asleep], [], "part", ["sleep", "wake"], {
      time_ms: [1000, 2000],
    });
    expect(now()).toBe(0);
    take(1);
    expect(now()).toBe(1);
    const parts = [...labels.values()].map((l) => [l.class_id, Object.values(l.data).slice(0, 2)]);
    expect(parts.sort()).toEqual([["sleep", [0, 1000]], ["sleep", [2000, 4000]], ["wake", [1000, 2000]]]); // biome-ignore format: one line
  });

  it("does not take a question that nobody answered yet for a no", () => {
    const about = { class_id: "night" };
    const { take, now, labels } = open([], [says("night", false)], "answer", [null, false], about);
    expect(now()).toBe(0);
    expect([...take(1).values()]).toMatchObject([{ class_id: "night", data: { value: false } }]);
    expect([now(), labels.size]).toEqual([1, 1]);
  });

  it("answers like somebody else, with what is asked only because of it", () => {
    const theirs = [says("topic", "war"), says("where", "at sea")];
    const { take, now, labels } = open([], theirs, "answer", [null, "war"], { class_id: "topic" });
    expect(now()).toBe(0);
    const answers = [...take(1).values()].map((l) => [l.class_id, "value" in l.data && l.data.value]); // biome-ignore format: one line
    expect(answers).toEqual([["topic", "war"], ["where", "at sea"]]); // biome-ignore format: one line
    expect([now(), labels.size]).toEqual([1, 2]);
  });
});
