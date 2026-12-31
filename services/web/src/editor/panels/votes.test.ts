import { expect, test } from "vitest";
import type { Question } from "../types";
import { mostSaid, startOf, unlikeMost, votesOn } from "./votes";

type Sets = Parameters<typeof votesOn>[0];
const said = (...answers: unknown[]) =>
  answers.map((value, i) => ({
    stage: "annotate",
    user: { id: String(i), name: `Rater ${i}` },
    annotations: value === null ? [] : [{ kind: "answer", class_id: "q", data: { value } }],
  })) as unknown as Sets;
const options = ["joy", "anger", "neutral"].map((id) => ({
  id,
  name: id,
  alone: id === "neutral",
}));
const one = { id: "q", type: "select", options } as unknown as Question;
const several = { ...one, type: "multiselect" } as Question;
const most = (question: Question, ...answers: unknown[]) =>
  mostSaid(question, votesOn(said(...answers), question)!);

test("votes are counted for each option, without those who gave no answer", () => {
  const votes = votesOn(said(["joy"], ["joy", "anger"], null), several)!;
  expect(votes.people).toBe(2);
  expect(votes.given.map((v) => [v.value, v.count])).toEqual([
    ["joy", 2],
    ["anger", 1],
  ]);
  expect(votes.given[0]!.who.map((p) => p.name)).toEqual(["Rater 0", "Rater 1"]);
  expect(votesOn(said("joy"), one)).toBeNull();
});

test("what most said is the answer with the most votes, if there is one", () => {
  expect(most(one, "joy", "joy", "anger", "neutral")).toBe("joy");
  expect(most(one, "joy", "joy", "anger", "anger")).toBeNull();
  expect(most(one, "joy", "anger")).toBeNull();
});

test("of several choices, what most said is each that more than half made", () => {
  expect(most(several, ["joy", "anger"], ["anger", "joy"], ["joy"])).toEqual(["joy", "anger"]);
  expect(most(several, ["joy"], ["joy"], ["anger"], ["neutral"])).toEqual(["joy"]);
  expect(most(several, ["joy"], ["joy"], ["anger"], ["anger"], ["neutral"])).toEqual([
    "joy",
    "anger",
  ]);
  expect(most(several, ["joy"], ["joy"], ["neutral"], ["neutral"])).toBeNull();
});

/** Of three people two agree about the first question and none about the second one. */
test("starts a review with what most said, and leaves open what is tied", () => {
  const questions = [
    { id: "kind", title: "Kind", type: "select" },
    { id: "tone", title: "Tone", type: "select" },
    { id: "better", title: "Better", type: "preference" },
  ];
  const answers = (kind: string, tone: string, better: number) =>
    Object.entries({ kind, tone, better }).map(([id, value]) => ({
      kind: "answer",
      class_id: id,
      data: { value, note: `${value}, because` },
    }));
  const sets = [answers("a", "x", 1), answers("b", "y", -1), answers("b", "z", -3)];
  const workspace = {
    work: { stage: "review", version: 0 },
    label_schema: { questions },
    annotations: sets[0],
    others: sets.map((annotations) => ({ stage: "annotate", state: "submitted", annotations })),
  } as unknown as Parameters<typeof startOf>[0];
  expect(startOf(workspace)).toEqual([
    { question: "kind", value: "b", note: "b, because" },
    { question: "tone", value: null },
    { question: "better", value: -1, note: "-1, because" },
  ]);
  expect(startOf({ ...workspace, work: { ...workspace.work!, version: 1 } })).toEqual([]);
  expect(unlikeMost(workspace)).toEqual([workspace.others[0]]);
  const [, second, third] = workspace.others;
  expect(unlikeMost({ ...workspace, others: [second!, third!] })).toEqual([]);
});
