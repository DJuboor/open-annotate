import { expect, test } from "vitest";
import {
  addClasses,
  changeId,
  complete,
  type Full,
  familyOf,
  idFor,
  indent,
  into,
  moveBefore,
  namesIn,
  numberUpTo,
  type ObjectClass,
  outdent,
  readCriterion,
  readField,
  readRelation,
  settleIds,
  treeOf,
  without,
} from "./edits";
import { differing, merge, taking } from "./merge";

const cls = (id: string, more: Partial<ObjectClass> = {}): ObjectClass => ({
  id,
  name: id,
  color: "#0072B2",
  kinds: ["bbox"],
  ...more,
});
const make = (...classes: ObjectClass[]): Full => ({ classes, questions: [], relations: [] });

test("ids look like those the server makes", () => {
  expect(idFor("Très bon!", new Set())).toBe("Tres_bon");
  expect(idFor("Traffic light", new Set(["Traffic_light"]))).toBe("Traffic_light_2");
  expect(idFor("交通灯", new Set())).toBe("id");
});

test("pasted names keep their order, colors and parents", () => {
  expect(namesIn("car, bus; truck").map((n) => n.name)).toEqual(["car", "bus", "truck"]);
  expect(namesIn("人名、場所，日付").map((n) => n.name)).toEqual(["人名", "場所", "日付"]);
  expect(namesIn("شخص، مكان؛ منظمة").map((n) => n.name)).toEqual(["شخص", "مكان", "منظمة"]);
  expect(namesIn("Vehicle\n  Car #ff0000\n  Bus\n\nPerson\n\tChild\r\n")).toEqual([
    { name: "Vehicle" },
    { name: "Car", parent: 0, color: "#FF0000" },
    { name: "Bus", parent: 0 },
    { name: "Person" },
    { name: "Child", parent: 3 },
  ]);
  expect(namesIn("- cat\n2. dog\n2 wheeler").map((n) => n.name)).toEqual([
    "cat",
    "dog",
    "2 wheeler",
  ]);
});

test("adding classes skips those that exist and links parents", () => {
  const { schema, added } = addClasses(make(cls("car", { name: "Car" })), namesIn("car\n  Taxi"), [
    "bbox",
  ]);
  expect(added).toEqual(["Taxi"]);
  expect(schema.classes[1]).toMatchObject({ name: "Taxi", parent: "car", kinds: ["bbox"] });
  expect(schema.classes[1]!.color).not.toBe("#0072B2");
});

test("one line is enough for a question", () => {
  expect(readField("Is it readable?")).toEqual({ name: "Is it readable?", type: "boolean" });
  expect(readField("Weather: sun, rain")).toMatchObject({
    name: "Weather",
    type: "select",
    options: [{ id: "sun" }, { id: "rain" }],
  });
  expect(readField("天気：晴れ、雨、雪")).toMatchObject({
    name: "天気",
    options: [{ name: "晴れ" }, { name: "雨" }, { name: "雪" }],
  });
  expect(readField("Quality 1-5")).toEqual({ name: "Quality", type: "rating", min: 1, max: 5 });
  expect(readField("How sure are you, 0 to 10?")).toMatchObject({
    name: "How sure are you?",
    min: 0,
    max: 10,
  });
  expect(readField("Note: look closely").type).toBe("boolean");
  expect(readField("Damaged: yes, no")).toEqual({ name: "Damaged", type: "boolean" });
});

test("criteria come with their points", () => {
  expect(readCriterion("+5 Names a source")).toEqual({ weight: 5, title: "Names a source" });
  expect(readCriterion("−10: Harmful error")).toEqual({ weight: -10, title: "Harmful error" });
  expect(readCriterion("Clear language (+2.5)")).toEqual({ weight: 2.5, title: "Clear language" });
  expect(readCriterion("Is polite")).toEqual({ weight: 1, title: "Is polite" });
});

test("a relation names its classes", () => {
  const classes = [cls("per", { name: "Person" }), cls("org", { name: "Organization" })];
  expect(readRelation("works for: person > Organization", classes)).toEqual({
    name: "works for",
    source: ["per"],
    target: ["org"],
  });
});

test("a new id is used everywhere", () => {
  const schema: Full = {
    classes: [cls("a"), cls("b", { parent: "a" })],
    questions: [
      { id: "q", title: "q", type: "boolean" },
      { id: "r", title: "r", type: "text", show_if: { field: "q", any_of: [false] } },
    ],
    relations: [{ id: "rel", name: "rel", source: ["a"], target: ["b"] }],
  };
  const classes = changeId(schema, "classes", "a", "z");
  expect(classes.classes[1]!.parent).toBe("z");
  expect(classes.relations[0]!.source).toEqual(["z"]);
  expect(changeId(schema, "questions", "q", "z").questions[1]!.show_if!.field).toBe("z");
});

test("ids of options follow their names until they are published", () => {
  const options = [
    { id: "x", name: "Red" },
    { id: "y", name: "Blue" },
  ];
  expect(settleIds(options, new Set(["y"])).list.map((o) => o.id)).toEqual(["Red", "y"]);
});

test("removing a class leaves nothing that points to it", () => {
  const schema: Full = {
    ...make(cls("a"), cls("b", { parent: "a" }), cls("c", { parent: "b" })),
    relations: [
      { id: "r", name: "r", source: ["a", "b"], target: [] },
      { id: "s", name: "s", source: ["b"], target: ["a"] },
    ],
  };
  const left = without(schema, "classes", new Set(["b"]));
  expect(left.classes.map((c) => [c.id, c.parent ?? null])).toEqual([
    ["a", null],
    ["c", "a"],
  ]);
  expect(left.relations).toEqual([{ id: "r", name: "r", source: ["a"], target: [] }]);
});

test("classes stand below their parent, and circles do not hide any", () => {
  const classes = [cls("a"), cls("b"), cls("c", { parent: "a" }), cls("d", { parent: "c" })];
  expect(treeOf(classes).map((r) => `${r.item.id}${r.depth}`)).toEqual(["a0", "c1", "d2", "b0"]);
  expect([...familyOf(classes, ["a"])]).toEqual(["a", "c", "d"]);
  expect(treeOf([cls("a", { parent: "b" }), cls("b", { parent: "a" })])).toHaveLength(2);
  expect(
    moveBefore(classes, new Set(["c", "d"]), "b")
      .map((c) => c.id)
      .join(""),
  ).toBe("acdb");
});

test("changes of two people to different things are put together", () => {
  const base = make(cls("a"), cls("b"));
  const mine = make(cls("a", { color: "#000000" }), cls("b"), cls("m"));
  const theirs = make(cls("t"), cls("a"));
  const { schema, clashes, news } = merge(base, mine, theirs);
  expect(schema.classes.map((c) => c.id)).toEqual(["t", "a", "m"]);
  expect(schema.classes[1]!.color).toBe("#000000");
  expect(clashes).toEqual([]);
  expect(news).toEqual(["removed the class “b”", "added the class “t”"]);
});

test("changes of two people to the same thing are named", () => {
  const base = make(cls("a"));
  const theirs = make(cls("a", { color: "#111111", description: "Cars" }));
  const { schema, clashes } = merge(base, make(cls("a", { name: "A" })), theirs);
  expect(schema.classes[0]!.name).toBe("A");
  expect(differing(clashes[0]!)).toBe(
    "name (yours “A”, theirs “a”), color, description (yours empty, theirs “Cars”)",
  );
  expect(taking(schema, clashes).classes[0]!.color).toBe("#111111");
  expect(merge(base, make(), theirs).clashes[0]!.mine).toBeNull();
  // The server fills in defaults, which is no change.
  const filled = complete({ classes: [cls("a", { attributes: [], parent: null })] });
  expect(merge(base, base, filled).news).toEqual([]);
});

const tree = (schema: Full) =>
  treeOf(schema.classes)
    .map((r) => `${r.item.id}${r.depth}`)
    .join(" ");

test("classes go one level in and out again", () => {
  const schema = make(cls("a"), cls("b"), cls("c", { parent: "b" }), cls("d"));
  const inside = indent(schema, "classes", new Set(["b"]));
  expect(tree(inside)).toBe("a0 b1 c2 d0");
  expect(indent(inside, "classes", new Set(["b"]))).toBe(inside);
  expect(tree(outdent(inside, "classes", new Set(["b"])))).toBe("a0 b0 c1 d0");
  expect(tree(into(schema, "classes", new Set(["a", "d"]), "c"))).toBe("b0 c1 a2 d2");
  // Nothing can stand below itself.
  expect(into(schema, "classes", new Set(["b"]), "c")).toBe(schema);
});

test("questions join a group and leave it", () => {
  const ask = (id: string, group?: string) => ({ id, title: id, type: "text" as const, group });
  const schema = { ...make(), questions: [ask("a", "G"), ask("b", "G"), ask("c"), ask("d")] };
  const groups = (s: Full) => s.questions.map((q) => `${q.id}${q.group ?? ""}`).join(" ");
  const joined = indent(schema, "questions", new Set(["c"]));
  expect(groups(joined)).toBe("aG bG cG d");
  expect(groups(outdent(joined, "questions", new Set(["a"])))).toBe("bG cG a d");
  expect(groups(into(schema, "questions", new Set(["d"]), "G"))).toBe("aG bG dG c");
});

test("a numbered group grows and shrinks at its end", () => {
  const speech = { attributes: [{ id: "unclear", name: "Unclear", type: "boolean" as const }] };
  const schema = make(
    cls("speakers", { kinds: [], interchangeable: true }),
    cls("speaker_1", { name: "Speaker 1", parent: "speakers", ...speech }),
    cls("noise"),
  );
  const four = numberUpTo(schema, "speakers", 4);
  expect(tree(four)).toBe("speakers0 speaker_11 speaker_21 speaker_31 speaker_41 noise0");
  expect(four.classes[4]).toMatchObject({ name: "Speaker 4", ...speech });
  expect(new Set(four.classes.slice(1, 5).map((c) => c.color)).size).toBe(4);
  expect(tree(numberUpTo(four, "speakers", 2))).toBe("speakers0 speaker_11 speaker_21 noise0");
  expect(numberUpTo(schema, "speakers", 0)).toBe(schema);
});

test("the length of a part that somebody else wrote stays when both changed the draft", () => {
  const base = make(cls("wake"));
  const mine = make(cls("wake", { name: "Awake" }));
  const { schema, clashes } = merge(base, mine, { ...base, part_ms: 30_000 });
  expect(schema.part_ms).toBe(30_000);
  expect(schema.classes[0]?.name).toBe("Awake");
  expect(clashes).toEqual([]);
});

test("sounds stay in their words when an id changes, and go to the sentence without the words", () => {
  const given = make(
    cls("sentence"),
    cls("word", { within: "sentence" }),
    cls("sound", { within: "word", fills: true }),
  );
  expect(changeId(given, "classes", "word", "w").classes[2]!.within).toBe("w");
  const left = without(given, "classes", new Set(["word"]));
  expect(left.classes.map((c) => c.within)).toEqual([undefined, "sentence"]);
});
