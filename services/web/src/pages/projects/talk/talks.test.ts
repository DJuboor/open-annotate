import { expect, test } from "vitest";
import type { Schemas } from "@/api/client";
import { canReply, lacking, lengthInWords, topicsOf, whoInWords, withRules } from "./talks";

const [a, b, c] = ["a", "b", "c"].map((model_id) => ({ model_id }));

test("topics are lines, without the bullets of a copied list", () => {
  const text = "Cancel a hotel\n\n  - Plan a dinner \n2. Bake bread\n10 ways to say no";
  const once = ["Cancel a hotel", "Plan a dinner", "Bake bread", "10 ways to say no"];
  expect(topicsOf({ kind: "topics", text, each: 1 })).toEqual(once);
  expect(topicsOf({ kind: "topics", text, each: 2 })).toEqual([...once, ...once]);
  expect(topicsOf({ kind: "free", many: 3 })).toEqual(["", "", ""]);
});

test("it says what is missing until enough models answer", () => {
  expect(lacking({ answers: 2 })).toBe("Choose who answers, at least two");
  expect(lacking({ answers: 1 })).toBe("Choose who answers");
  expect(lacking({ answers: 2, models: [a!] })).toBe("2 answers to a message need 1 more");
  expect(lacking({ answers: 2, models: [a!, a!] })).toBeNull();
});

test("the least and the most messages never cross", () => {
  expect(withRules({ min_turns: 2, max_turns: 5 }, { min_turns: 8 })).toMatchObject({
    min_turns: 8,
    max_turns: 8,
  });
  expect(withRules({ min_turns: 4, max_turns: 5 }, { max_turns: 2 })).toMatchObject({
    min_turns: 2,
    max_turns: 2,
  });
});

test("rules in words", () => {
  expect(whoInWords({ models: [a!, b!, c!], answers: 2 })).toBe("2 of 3 models answer");
  expect(whoInWords({ models: [a!], answers: 1 })).toBe("1 model answers");
  expect(lengthInWords({ min_turns: 2, max_turns: 10 })).toBe("2 to 10 messages");
  expect(lengthInWords({ min_turns: 3, max_turns: 3 })).toBe("3 messages");
});

test("a served function can talk when it says so", () => {
  const served = { kind: "http", capabilities: [] as Schemas["Capability"][] };
  const model = (more: object) => ({ ...served, ...more }) as Schemas["ModelOut"];
  expect(canReply(model({}))).toBe(false);
  expect(canReply(model({ capabilities: [{ task: "reply", modalities: ["chat"] }] }))).toBe(true);
  expect(canReply(model({ kind: "openai" }))).toBe(true);
});
