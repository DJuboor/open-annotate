import { expect, test } from "vitest";
import { changeInWords, nameOfWork } from "./spoken";
import type { Label, Workspace } from "./types";

const joy = { id: "joy", name: "Joy" };
const label_schema = {
  classes: [{ id: "person", name: "Person", color: "#D55E00", kinds: ["span"] }],
  questions: [
    { id: "feeling", title: "Which emotion?", type: "multiselect", options: [joy] },
    { id: "why", title: "Why?", type: "text" },
  ],
};
const item = { id: "i", key: "eeg9hgy", modality: "text", content: { text: "🙂 Angela Merkel" } };
const workspace = { label_schema, item } as unknown as Workspace;
const label = (class_id: string, kind: string, data: object) =>
  ({ id: class_id, class_id, kind, data, attributes: {}, source: "human" }) as unknown as Label;
const labels = (...all: Label[]) => new Map(all.map((l) => [l.id, l]));

test("a screen reader says what a key just did, and nothing while somebody types", () => {
  const name = label("person", "span", { start: 2, end: 15 });
  const feeling = label("feeling", "answer", { value: ["joy"] });
  const why = (value: string) => label("why", "answer", { value });
  const said = (before: Label[], after: Label[]) =>
    changeInWords(labels(...before), labels(...after), workspace);
  expect(said([], [name])).toBe("Person: Angela Merkel");
  expect(said([name], [])).toBe("Removed Person: Angela Merkel");
  expect(said([name], [name, feeling])).toBe("Which emotion? Joy");
  expect(said([feeling], [])).toBe("Which emotion? No answer");
  expect(said([why("a")], [why("ab")])).toBe("");
  expect(said([], [name, feeling])).toBe(""); // many at once, such as what a model found
});

test("a text is called by its words, and a photo by its file", () => {
  expect(nameOfWork(workspace.item)).toBe("🙂 Angela Merkel");
  expect(nameOfWork({ ...workspace.item, key: "a.jpg", content: null })).toBe("a.jpg");
});
