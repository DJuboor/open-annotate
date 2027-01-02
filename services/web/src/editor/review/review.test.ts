import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Schemas } from "@/api/client";
import { MemoryServer } from "../memory";
import { startOf } from "../panels/votes";
import { EditorSession } from "../session";
import { type Label, type LabelSchema, newId, type Workspace } from "../types";
import { askedOf, Review, standingOf } from "./review";
import type { Dispute } from "./versions";
import { CALLS, type Version, withoutShared, worded } from "./words";

const SCHEMA = {
  classes: [
    {
      id: "car",
      name: "Car",
      kinds: ["bbox"],
      attributes: [{ id: "parked", name: "Parked", type: "boolean" }],
    },
    { id: "truck", name: "Truck", kinds: ["bbox"] },
  ],
  relations: [{ id: "tows", name: "tows" }],
  questions: [
    { id: "night", title: "Night?", type: "boolean" },
    { id: "why", title: "Why?", type: "text" },
    {
      id: "sky",
      title: "Sky?",
      type: "select",
      options: ["clear", "cloudy", "stars"].map((id) => ({ id, name: id })),
    },
  ],
};
const [ANN, BO, CY] = [newId(), newId(), newId()];

const label = (class_id: string, kind: string, data: object, attributes = {}): Label =>
  ({ id: newId(), class_id, kind, data, attributes, source: "human", edited: false }) as never;
const box = (class_id: string, x: number, attributes = {}) =>
  label(class_id, "bbox", { x, y: 0, w: 10, h: 10 }, attributes);
const says = (question: string, value: unknown) => label(question, "answer", { value });

const dispute = (about: string, said: [string[], unknown][], more: Partial<Dispute> = {}) =>
  ({
    id: `${about} ${more.name ?? more.class_id ?? ""}`,
    about,
    said: said.map(([by, value]) => ({ by, value })),
    class_id: "car",
    name: null,
    target: null,
    labels: {},
    joins: [],
    links: [],
    time_ms: null,
    ...more,
  }) as Dispute;
const idsOf = (by: Record<string, Label>) =>
  Object.fromEntries(Object.entries(by).map(([who, { id }]) => [who, [id]]));

let sessions: EditorSession[];
beforeEach(() => {
  sessions = [];
  localStorage.clear();
});
afterEach(async () => {
  for (const session of sessions) await session.close();
});

type Made = [who: string, labels: Label[], stage?: "review"];
/** A review of what Ann, Bo and Cy labeled, which starts from the first labels. */
function open(sets: Made[], disputes: Dispute[], readOnly = false, item = {}, more = {}) {
  const workspace = {
    task: { id: "t", state: "review", round: 1 },
    project: { id: "p", name: "Cars", instructions: "", workflow: {} },
    item: { id: "i", key: "a.jpg", modality: "image", content: null, ...item },
    response_order: [],
    former_parts: [],
    label_schema: SCHEMA,
    work: readOnly
      ? null
      : { id: "r", stage: "review", state: "active", version: 0, based_on: sets[0]![0] },
    annotations: sets[0]![1],
    shown: sets[0]![0],
    others: sets.map(([assignment_id, annotations, stage = "annotate"], i) => ({
      assignment_id,
      user: { id: `u${i}`, name: ["Ann Lee", "Bo Ray", "Cy Fox"][i], has_account: true },
      stage,
      state: "submitted",
      annotations,
    })),
    comments: [],
    ...more,
  } as unknown as Workspace;
  const task = new MemoryServer().add({ id: "p" } as Schemas["ProjectDetail"], workspace);
  const session = new EditorSession(task.workspace());
  sessions.push(session);
  const review = new Review(session, disputes);
  session.review = review;
  const standings = () => disputes.map((d) => standingOf(d, review.state));
  const now = () => [...session.state.labels.values()];
  return { session, review, standings, now };
}

describe("a review of several people", () => {
  it("starts with what most of them said, and leaves to a person where that is tied", () => {
    const [a, b, c] = [box("car", 0), box("truck", 1), box("truck", 2)];
    const answers = [says("night", true), says("night", false)];
    const disputes = [
      dispute("class", [[[BO, CY], "truck"], [[ANN], "car"]], { labels: idsOf({ [ANN]: a, [BO]: b, [CY]: c }) }), // biome-ignore format: one line
      dispute("answer", [[[ANN], true], [[BO], false]], { class_id: "night" }), // biome-ignore format: one line
    ];
    const sets: [string, Label[]][] = [
      [ANN, [a, answers[0]!]],
      [BO, [b, answers[1]!]],
      [CY, [c]],
    ];
    const { session, review, standings, now } = open(sets, disputes);
    review.begin(startOf(session.state.workspace));
    expect(now()).toMatchObject([{ id: a.id, class_id: "truck" }]);
    expect(standings()).toEqual(["most", "open"]);
    expect(session.state.canUndo, "nobody has done anything yet").toBe(false);
    expect(review.undecided).toEqual([disputes[1]]);
  });

  it("goes on with every decision, and a step back opens the question again", () => {
    const [a, b] = [box("car", 0), box("truck", 1)];
    const [only, other] = [box("car", 50), box("car", 90)];
    const disputes = [
      dispute(
        "class",
        [
          [[ANN], "car"],
          [[BO], "truck"],
        ],
        { labels: idsOf({ [ANN]: a, [BO]: b }) },
      ),
      dispute(
        "there",
        [
          [[BO], "car"],
          [[ANN], null],
        ],
        { labels: idsOf({ [BO]: only }) },
      ),
    ];
    const { session, review, standings, now } = open([[ANN, [a, other]], [BO, [b, only]]], disputes); // biome-ignore format: one line
    review.goOn();
    expect(review.state.open).toBe(disputes[0]!.id);
    expect([...session.state.selected]).toEqual([a.id]);
    review.take(1);
    expect(now()[0]).toMatchObject({ id: a.id, class_id: "truck" });
    expect(review.state.open).toBe(disputes[1]!.id);
    expect(session.state.ghosts, "what only one of them marked can be seen").toMatchObject([
      { class_id: "car", data: { x: 50 } },
    ]);
    review.take(0);
    expect(now().map((l) => "x" in l.data && l.data.x)).toEqual([0, 90, 50]);
    expect([review.state.open, standings()]).toEqual([null, ["settled", "settled"]]);
    session.undo();
    expect([review.state.open, now().length]).toEqual([disputes[1]!.id, 2]);
    expect(standings()).toEqual(["settled", "open"]);
  });

  it("takes what somebody does by hand as decided, and not what follows from it", () => {
    const [a, b] = [box("car", 0, { parked: true }), box("car", 3)];
    const labels = idsOf({ [ANN]: a, [BO]: b });
    const disputes = [
      dispute("place", [[[ANN], null], [[BO], null]], { labels }), // biome-ignore format: one line
      dispute(
        "attribute",
        [
          [[ANN], true],
          [[BO], null],
        ],
        { name: "parked", labels },
      ),
    ];
    const { session, review, standings } = open(
      [
        [ANN, [a]],
        [BO, [b]],
      ],
      disputes,
    );
    review.goOn();
    expect(session.state.ghosts).toMatchObject([{ data: { x: 3 } }]);
    expect([...session.state.tags.values()]).toEqual(["Ann", "Bo"]);
    review.edit();
    session.update(a.id, { data: { x: 1, y: 0, w: 10, h: 10 } });
    expect(review.state.now.get(disputes[0]!.id), "like nobody had it").toBe(-1);
    expect(standings()).toEqual(["settled", "open"]);
    session.undo();
    expect([review.state.editing, standings()], "goes on by hand").toEqual([true, ["open", "open"]]); // biome-ignore format: one line
    session.redo();
    session.select([]);
    expect(review.state, "comes back to the question").toMatchObject({
      open: disputes[0]!.id,
      editing: false,
    });
    session.reclass([a.id], "truck");
    expect(askedOf(disputes, review.state), "trucks are not asked whether they are parked").toEqual(
      [disputes[0]],
    );
  });

  it("goes on after one choice at the questions, and stays where words are written", () => {
    const disputes = [
      dispute(
        "answer",
        [
          [[ANN], true],
          [[BO], false],
        ],
        { class_id: "night" },
      ),
      dispute(
        "answer",
        [
          [[ANN], "dark"],
          [[BO], "stars"],
        ],
        { class_id: "why", id: "why" },
      ),
    ];
    const sets: [string, Label[]][] = [
      [ANN, [says("night", true), says("why", "dark")]],
      [BO, [says("night", false), says("why", "stars")]],
    ];
    const { session, review, standings } = open(sets, disputes);
    review.goOn();
    session.answer("night", false);
    expect(review.state.open).toBe("why");
    session.answer("why", "it is dark, with stars");
    expect([review.state.open, standings()]).toEqual(["why", ["settled", "settled"]]);
  });

  it("takes an answer that nobody else gave, and no answer for nothing decided", () => {
    const disputes = [
      dispute("answer", [[[ANN], "clear"], [[BO], "cloudy"]], { class_id: "sky" }), // biome-ignore format: one line
    ];
    const sets: [string, Label[]][] = [
      [ANN, [says("sky", "clear")]],
      [BO, [says("sky", "cloudy")]],
    ];
    const { session, review, standings } = open(sets, disputes);
    review.begin(startOf(session.state.workspace));
    review.goOn();
    review.edit();
    review.done();
    expect([review.state.editing, standings()]).toEqual([false, ["open"]]);
    review.edit();
    session.answer("sky", "stars");
    expect([review.state.open, standings()]).toEqual([null, ["settled"]]);
    session.undo();
    expect([review.state.open, standings()]).toEqual([disputes[0]!.id, ["open"]]);
  });

  it("remembers what was decided, and lets go of it when somebody selects something else", () => {
    const [a, b, c] = [box("car", 0), box("truck", 1), box("car", 50)];
    const disputes = [
      dispute(
        "class",
        [
          [[ANN], "car"],
          [[BO], "truck"],
        ],
        { labels: idsOf({ [ANN]: a, [BO]: b }) },
      ),
    ];
    const sets: [string, Label[]][] = [
      [ANN, [a, c]],
      [BO, [b, c]],
    ];
    const first = open(sets, disputes);
    first.review.goOn();
    first.review.take(0);
    const { session, review, standings } = open(sets, disputes);
    expect(standings()).toEqual(["settled"]);
    review.go(disputes[0]!.id);
    session.select([c.id]);
    expect(review.state.open).toBeNull();
    expect([...session.state.selected]).toEqual([c.id]);
  });

  it("changes nothing for somebody who only looks", () => {
    const [a, b] = [box("car", 0), box("truck", 1)];
    const disputes = [
      dispute(
        "class",
        [
          [[ANN], "car"],
          [[BO], "truck"],
        ],
        { labels: idsOf({ [ANN]: a, [BO]: b }) },
      ),
    ];
    const { review, now } = open(
      [
        [ANN, [a]],
        [BO, [b]],
      ],
      disputes,
      true,
    );
    review.goOn();
    review.take(1);
    expect(now()).toMatchObject([{ class_id: "car" }]);
    expect(review.state.open).toBe(disputes[0]!.id);
  });
});

it("begins with what an earlier review decided, and has nothing left to decide", () => {
  const [a, b] = [box("car", 0), box("truck", 1)];
  const final = { ...b, id: newId() };
  const labels = idsOf({ [CY]: final, [ANN]: a, [BO]: b });
  const disputes = [
    dispute(
      "class",
      [
        [[ANN], "car"],
        [[BO], "truck"],
      ],
      { labels },
    ),
  ];
  const { review, standings } = open([[CY, [final], "review"], [ANN, [a]], [BO, [b]]], disputes); // biome-ignore format: one line
  expect([review.state.now.get(disputes[0]!.id), standings()]).toEqual([1, ["most"]]);
  review.goOn();
  expect(review.state.open, "it is gone through all the same").toBe(disputes[0]!.id);
  review.take(1);
  expect([review.state.open, standings()]).toEqual([null, ["settled"]]);
});

it("asks about a chat part by part, with the responses where this task shows them", () => {
  const content = { messages: [], responses: [{ id: "x" }, { id: "y" }] };
  const questions = [
    { id: "best", title: "Which is best?", type: "text" },
    { id: "send", title: "Send it?", type: "boolean", scope: "response" },
    { id: "true", title: "True?", type: "boolean", scope: "response" },
  ];
  const asked = (class_id: string, target: string | null = null) =>
    dispute("answer", [[[ANN], true], [[BO], false]], { id: `${class_id} ${target}`, class_id, target }); // biome-ignore format: one line
  const given = [
    ...[asked("best"), asked("send", "responses/x"), asked("send", "responses/y")],
    ...[asked("true", "responses/x"), asked("true", "responses/y")],
  ];
  const shown = { response_order: ["y", "x"], label_schema: { questions } };
  const item = { modality: "chat", content };
  const { review } = open([[ANN, []], [BO, []]], given, false, item, shown); // biome-ignore format: one line
  expect(review.disputes.map((d) => d.id)).toEqual([
    "best null",
    "send responses/y",
    "true responses/y",
    "send responses/x",
    "true responses/x",
  ]);
});

it("says from when to when people followed a thing, as exactly as tells them apart", () => {
  const followed = (last: number) =>
    label("car", "bbox", {
      keyframes: [{ frame: 5, shape: { x: 0, y: 0, w: 10, h: 10 } }],
      end_frame: last,
    });
  const asked = (fps: number | null, ...lasts: [number, number]) => {
    const [a, b] = lasts.map(followed) as [Label, Label];
    const time = dispute("place", [[[ANN], null], [[BO], null]], { name: "when", labels: idsOf({ [ANN]: a, [BO]: b }) }); // biome-ignore format: one line
    const { review } = open([[ANN, [a]], [BO, [b]]], [time], false, { fps, frame_count: 100 }); // biome-ignore format: one line
    const { title, versions } = worded(review, time, SCHEMA as LabelSchema, false, CALLS);
    return [title, ...versions.map((version) => version.text)];
  };
  expect(asked(10, 39, 74)).toEqual(["Time", "0:01–0:04", "0:01–0:08"]);
  expect(asked(10, 39, 41)).toEqual(["Time", "0:00.5–0:04.0", "0:00.5–0:04.2"]);
  expect(asked(null, 39, 74)).toEqual(["Slices", "6–40", "6–75"]);
});

it("says from when to when people heard something, and what somebody made of it by hand", () => {
  const heard = (start_ms: number, end_ms: number) => label("car", "segment", { start_ms, end_ms });
  const asked = (...times: [number, number][]) => {
    const [a, b, mine] = times.map(([start, end]) => heard(start, end)) as [Label, Label, Label?];
    const time = dispute("place", [[[ANN], null], [[BO], null]], { labels: idsOf({ [ANN]: a, [BO]: b }) }); // biome-ignore format: one line
    const { session, review } = open([[ANN, [a]], [BO, [b]]], [time]); // biome-ignore format: one line
    if (mine) session.change((draft) => draft.put({ ...a, data: mine.data } as Label));
    const { title, versions, own } = worded(review, time, SCHEMA as LabelSchema, false, CALLS);
    return [title, ...versions, ...(own ? [own] : [])].map((one) => (one as Version).text ?? one);
  };
  expect(asked([9052, 18583], [8950, 14450])).toEqual(["Time", "0:09–0:19", "0:09–0:14"]);
  expect(asked([3644, 4521], [3769, 4209]), "not 0:04–0:04").toEqual(["Time", "0:03.6–0:04.5", "0:03.8–0:04.2"]); // biome-ignore format: one line
  expect(asked([0, 9000], [0, 5000], [0, 7000])).toEqual(["Time", "0:00–0:09", "0:00–0:05", "0:00–0:07"]); // biome-ignore format: one line
});

it("shows of long texts only what is around the words that differ", () => {
  const [before, after] = ["He held a razor in one hand, and a wig in the other.", "He was very much confused by the collision, and began to mutter."]; // biome-ignore format: one line
  expect(withoutShared([`${before} It was him. ${after}`, `${before} ${after}`])).toEqual([
    "… a wig in the other. It was him. He was very much confused …",
    "… a wig in the other. He was very much confused …",
  ]);
  expect(withoutShared(["I see", "I sea"])).toEqual(["I see", "I sea"]);
  const sum = String.raw`\mathcal{L}(\theta) = -\mathbb{E}_{(x, y) \sim \mathcal{D}} \left[\log \sigma(\beta \log \pi_{\theta}(y \mid x) - \beta \log \pi(y \mid x))\right].`; // biome-ignore format: one line
  expect(withoutShared([`${sum} \\tag{7}`, sum.replaceAll(/ (?=[\\(=-])/g, "")])).toEqual([
    String.raw`… \pi(y \mid x))\right]. \tag{7}`,
    String.raw`… \pi(y\mid x))\right].`,
  ]);
  const spaced = `${before} ${before} ${after}`;
  expect(withoutShared([spaced, spaced.replaceAll(", ", ",")])[0], "only spaces").toBe(spaced);
});
