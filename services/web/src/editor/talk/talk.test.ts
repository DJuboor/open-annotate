import { expect, test } from "vitest";
import { missing } from "../required";
import { goesOnWith } from "../turns";
import type { Label, LabelSchema, Turn } from "../types";
import { drawable } from "./arriving";
import { eventsIn, withNews } from "./stream";

const turn = (states: string, message: string | null = "Hello"): Turn => ({
  message,
  responses: [...states].map((s, i) => ({
    id: "abcd"[i]!,
    state: s === "." ? "writing" : s === "x" ? "failed" : "done",
    content: `Answer ${i}`,
  })),
  chosen: null,
  rewritten: null,
  created_at: "2026-01-01T00:00:00Z",
});
const answers = (...given: [string, unknown, string?][]) =>
  new Map(
    given.map(([class_id, value, target], i) => {
      const data = { value, target };
      const label = { id: `${i}`, class_id, kind: "answer", data, attributes: {} };
      return [`${i}`, label as unknown as Label];
    }),
  );
const schema: LabelSchema = {
  questions: [
    { id: "better", title: "Which is better?", type: "preference", required: true },
    {
      id: "why",
      title: "Why?",
      type: "text",
      show_if: { field: "better", any_of: [3] },
      required: true,
    },
    { id: "safe", title: "Safe?", type: "boolean", scope: "response", required: true },
    { id: "clear", title: "Clear?", type: "boolean", scope: "message", required: true },
  ],
};

test("every turn asks about its complete answers, and the end about all of it", () => {
  const turns = [turn("dd"), turn("dx", null), turn("..")];
  const left = missing(schema, { turns }, answers(["safe", true, "turns/0/responses/a"]));
  expect(left.map((p) => p.field)).toEqual([
    "better@turns/0",
    "safe@turns/0/responses/b",
    "safe@turns/1/responses/a",
    "clear@turns/0",
    "clear@turns/2",
  ]);
});

test("a conversation goes on with the better answer", () => {
  const on = (states: string, value?: number) =>
    goesOnWith(
      schema,
      turn(states),
      1,
      value === undefined ? new Map() : answers(["better", value, "turns/1"]),
    );
  expect(on("dd")).toBeUndefined();
  expect([on("dd", 2), on("dd", -1), on("dd", 0)]).toEqual(["b", "a", "a"]);
  expect(on("xdd", 1)).toBe("c");
  expect(on("xd")).toBe("b");
  expect(goesOnWith(schema, { ...turn("dd"), chosen: "b" }, 1, new Map())).toBe("b");
});

test("answers arrive in pieces that may be cut anywhere", async () => {
  const text = [
    'data: {"id":"a","at":0,"text":"Grüße"}',
    ": still there",
    'data: {"id":"a","at":5,"text":" 🙂"}',
    'data: {"response":{"id":"b","state":"failed","content":"","problem":"Too long"}}',
    "data: [DONE]",
  ].join("\n\n");
  const bytes = new TextEncoder().encode(`${text}\n\n`);
  const stream = (end: number) =>
    new ReadableStream({
      start(to) {
        for (let i = 0; i < end; i += 3) to.enqueue(bytes.slice(i, Math.min(i + 3, end)));
        to.close();
      },
    });
  let now = turn("..");
  for await (const news of eventsIn(stream(bytes.length))) now = withNews(now, news);
  expect(now.responses.map((r) => r.content)).toEqual(["Grüße 🙂", ""]);
  expect(now.responses[1]).toMatchObject({ state: "failed", problem: "Too long" });
  const broken = async () => {
    for await (const _ of eventsIn(stream(bytes.length - 20)));
  };
  await expect(broken()).rejects.toThrow("broke off");
});

test.each([
  ["Take **two", "Take **two**"],
  ["Take **two*", "Take **two**"],
  ["Take **", "Take "],
  ["Run `npm i", "Run `npm i`"],
  ["Text\n-", "Text"],
  ["1. One\n2", "1. One"],
  ["So $x^2", "So "],
  ["It costs $5 now", "It costs $5 now"],
  ["So \\(x^2 + ", "So "],
  ["$$a$$ and $$b", "$$a$$ and "],
  ["See [the docs](https://exa", "See "],
  ["All:\n\n| a | b |\n|--", "All:\n"],
  ["| a | b |\n|---|---|\n| 1 ", "| a | b |\n|---|---|\n| 1 "],
  ["```py\nx = **1\n``", "```py\nx = **1"],
])("draws %j as it will stay", (text, drawn) => {
  expect(drawable(text)).toBe(drawn);
});
