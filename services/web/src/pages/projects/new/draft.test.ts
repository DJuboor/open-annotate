import { expect, test } from "vitest";
import type { Schemas } from "@/api/client";
import {
  addClasses,
  addQuestion,
  answersFromTags,
  changeQuestion,
  fitsData,
  fitTogether,
  listed,
  newId,
  schemaFromTags,
  templateFor,
  usualClass,
  withoutClass,
  withoutQuestion,
  writtenAnswers,
} from "./draft";

const car = { id: "car", name: "Car", color: "#0072B2", kinds: ["bbox" as const] };
const person = { id: "person", name: "Person", color: "#E69F00", kinds: ["bbox" as const] };

test("ids are readable and never repeat", () => {
  expect(newId("Traffic light", new Set())).toBe("traffic-light");
  expect(newId("Été", new Set(["ete"]))).toBe("ete-2");
  expect(newId("信号", new Set())).toBe("class");
});

/** Given pictures with two tags on one, each tag is an answer, and people choose several. */
test("tags become a question, of which any can be taken out", () => {
  const tags = {
    items: 9,
    tagged: 8,
    tags: [
      ["ship", 5],
      ["car park", 3],
      ["night", 1],
    ] as [string, number][],
    together: [["night", "ship"]] as [string, string][],
  };
  const schema = schemaFromTags(tags, "image");
  expect(schema.questions).toMatchObject([
    { title: "What does it show?", type: "multiselect", required: true },
  ]);
  const id = schema.questions![0]!.id;
  expect(answersFromTags(tags, "image", schema)).toEqual({
    ship: `${id}:ship`,
    "car park": `${id}:car-park`,
    night: `${id}:night`,
  });
  const fewer = changeQuestion(schema, id, "What is there?", ["ship", "car park", "field"]);
  expect(fitTogether(fewer, tags, "image").questions![0]!.type).toBe("multiselect");
  expect(answersFromTags(tags, "image", fewer), "a new name in the place of a tag").toEqual({
    ship: `${id}:ship`,
    "car park": `${id}:car-park`,
    night: `${id}:field`,
  });
  const without = changeQuestion(schema, id, "What is there?", ["Vessel", "car park"]);
  expect(fitTogether(without, tags, "image").questions![0]!.type).toBe("select");
  expect(answersFromTags(tags, "image", without)).toEqual({
    ship: `${id}:vessel`,
    "car park": `${id}:car-park`,
  });
});

test("folders become a question too, without the slash that tells them from tags", () => {
  const tags = { items: 9, tagged: 8, together: [] };
  const folders = {
    ...tags,
    tags: [
      ["rose/", 5],
      ["tulip/", 3],
    ] as [string, number][],
  };
  const schema = schemaFromTags(folders, "image");
  const [{ id, options }] = schema.questions as [Schemas["Question"]];
  expect(options?.map((o) => o.name)).toEqual(["rose", "tulip"]);
  expect(answersFromTags(folders, "image", schema)).toEqual({
    "rose/": `${id}:rose`,
    "tulip/": `${id}:tulip`,
  });
});

test("new classes copy how the first is marked, get free colors, and are added once", () => {
  const { classes } = addClasses({ classes: [car] }, ["Bus", "bus", "Car"], car);
  expect(classes?.map((c) => [c.id, c.color])).toEqual([
    ["car", "#0072B2"],
    ["bus", "#E69F00"],
  ]);
});

test("new classes on documents have a field for the words in the box, others have none", () => {
  const { classes } = addClasses({}, ["Supplier", "Total"], usualClass("document"));
  const text = { id: "text", name: "Text", type: "text" };
  expect(classes?.map((c) => c.attributes)).toEqual([[text], [text]]);
  expect(usualClass("image").attributes).toBeUndefined();
});

test("a removed class takes along the relations that need it", () => {
  const relations = [
    { id: "drives", name: "Drives", source: ["person"], target: ["car"] },
    { id: "near", name: "Near", source: ["person", "car"], target: [] },
  ];
  const left = withoutClass({ classes: [car, { ...person, parent: "car" }], relations }, "car");
  expect(left.relations).toEqual([{ id: "near", name: "Near", source: ["person"], target: [] }]);
  expect(left.classes?.[0]?.parent).toBeNull();
});

test("a removed question takes along those that depend on it", () => {
  const ask = (id: string, field?: string) => ({
    id,
    title: id,
    type: "boolean" as const,
    ...(field && { show_if: { field, any_of: [true] } }),
  });
  const questions = [ask("a"), ask("b", "a"), ask("c", "b"), ask("d")];
  expect(withoutQuestion({ questions }, "a").questions?.map((q) => q.id)).toEqual(["d"]);
});

test("a question is added with answers, or as yes and no", () => {
  const { questions } = addQuestion(
    addQuestion({ classes: [car] }, "Car", []),
    "What is the weather?",
    listed("Sun, Rain,, Rain"),
  );
  expect(questions).toEqual([
    { id: "car-2", title: "Car", type: "boolean", required: true },
    {
      id: "what-is-the-weather",
      title: "What is the weather?",
      type: "select",
      required: true,
      options: [
        { id: "sun", name: "Sun" },
        { id: "rain", name: "Rain" },
      ],
    },
  ]);
});

test("answers that stay keep what belongs to them, and what waited for the others is asked always", () => {
  const good = { id: "ok", name: "Good", hotkey: "g" };
  const wait = (id: string, any_of: string[]) => ({
    id,
    title: id,
    type: "text" as const,
    show_if: { field: "state", any_of },
  });
  const state = { id: "state", title: "State", type: "multiselect" as const };
  const questions = [
    { ...state, options: [good, { id: "bad", name: "Bad" }] },
    wait("why", ["bad"]),
    wait("praise", ["ok", "bad"]),
  ];
  const changed = changeQuestion({ questions }, "state", "How is it?", ["Good", "Fair"]);
  expect(changed.questions).toMatchObject([
    { title: "How is it?", type: "multiselect", options: [good, { id: "fair", name: "Fair" }] },
    { id: "why", show_if: null },
    { id: "praise", show_if: { any_of: ["ok"] } },
  ]);
  const without = changeQuestion(changed, "state", "Is it good?", []).questions?.[0];
  expect(without).toMatchObject({ type: "boolean", options: [] });
});

test("a scale is written as an answer, and changed in the same way", () => {
  const { questions } = addQuestion({}, "How sharp?", listed("1 to 5"));
  expect(questions).toMatchObject([{ title: "How sharp?", type: "rating", min: 1, max: 5 }]);
  expect(writtenAnswers(questions![0]!)).toBe("1 to 5");
  const change = (answers: string) =>
    changeQuestion({ questions }, questions![0]!.id, "How sharp?", listed(answers)).questions?.[0];
  expect(change("0-10")).toMatchObject({ type: "rating", min: 0, max: 10 });
  expect(change("Sharp, Soft")).toMatchObject({ type: "select", min: null, options: [{}, {}] });
});

test("a question in other words loses the explanation of the old one", () => {
  const usable = { id: "q", title: "Usable?", type: "boolean" as const, help: "No when blurred" };
  const { questions } = changeQuestion({ questions: [usable] }, "q", "Is it a kitchen?", null);
  expect(questions).toEqual([{ ...usable, title: "Is it a kitchen?", help: null }]);
  expect(changeQuestion({ questions: [usable] }, "q", "Usable?", []).questions).toMatchObject([
    { help: "No when blurred" },
  ]);
});

test("a comma in an answer that is there already does not split it", () => {
  const known = ["Calls a tool, and should", "Other"];
  expect(listed(known.join(", "), known)).toEqual(known);
  expect(listed(`${known.join(", ")}, New, `, known)).toEqual([...known, "New"]);
  expect(listed("良い、悪い，普通، جيد")).toEqual(["良い", "悪い", "普通", "جيد"]);
});

test("an X-ray gets another template than a stack of slices", () => {
  const scan = { modality: "volume" } as Schemas["ItemView"];
  expect(templateFor({ ...scan, frame_count: null })).toBe("xray-findings");
  expect(templateFor({ ...scan, frame_count: 305 })).toBeUndefined();
});

test("an episode of a robot gets the template for robots, and no other recording does", () => {
  const item = (metadata: object, beside: object[]) =>
    templateFor({ modality: "series", metadata, beside } as Schemas["ItemView"]);
  expect(item({ episode: 0 }, [{ name: "front" }])).toBe("robot-episodes");
  expect(item({ patient: 4 }, [{ name: "bed" }])).toBeUndefined();
});

test("a chat gets the template that fits what is in it", () => {
  const chat = (content: Schemas["ChatContent"]) =>
    templateFor({ modality: "chat", content } as Schemas["ItemView"]);
  const answer = { id: "a", content: "Yes" };
  const call = { id: "1", type: "function" as const, function: { name: "find", arguments: "{}" } };
  expect(chat({ responses: [answer, { ...answer, id: "b" }] })).toBe("pairwise-preference");
  expect(chat({ context: [{ text: "Source" }], responses: [answer] })).toBe(
    "retrieval-groundedness",
  );
  expect(chat({ messages: [{ role: "assistant", tool_calls: [call] }] })).toBe("agent-trace");
  expect(chat({ messages: [{ role: "user", content: "Hello" }] })).toBeUndefined();
});

test("a schema fits data on which one of its classes can be marked, or without classes", () => {
  const span = { ...person, kinds: ["span" as const] };
  expect(fitsData({ classes: [car] }, "text")).toBe(false);
  expect(fitsData({ classes: [car, span] }, "text")).toBe(true);
  expect(fitsData({ questions: [{ id: "q", title: "Q", type: "boolean" }] }, "text")).toBe(true);
});
