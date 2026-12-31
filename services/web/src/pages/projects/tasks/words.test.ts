import { expect, test } from "vitest";
import {
  answerText,
  history,
  said,
  shares,
  summarize,
  whenNotGold,
  whenReopened,
  whenSkipped,
} from "./words";

const lena = { id: "l", name: "Lena", email: "" };
const jiwoo = { id: "j", name: "Ji-woo", email: "" };
const event = (id: string, action: string, user: typeof lena, more = {}) => ({
  id,
  action,
  user,
  round: 1,
  comment: null,
  active_ms: 0,
  created_at: "2026-12-01T10:00:00Z",
  annotations: null,
  ...more,
});
const mark = (class_id: string, more = {}) => ({
  id: class_id,
  class_id,
  kind: "bbox" as const,
  data: {},
  attributes: {},
  source: "human" as const,
  confidence: null,
  edited: false,
  ...more,
});

test("history counts only the labels that are still there, and tells one return once", () => {
  const events = [
    event("0", "bring_in", lena, { comment: "CVAT" }),
    event("0a", "import", jiwoo),
    event("1", "submit", lena, { active_ms: 120_000 }),
    { ...event("1a", "ask_more", lena), user: null },
    event("2", "return", jiwoo, { comment: "One is missing" }),
    event("3", "return", jiwoo, { comment: "One is missing" }),
    event("4", "submit", lena, { round: 2, active_ms: 180_000 }),
    event("5", "accept", jiwoo, { round: 2 }),
  ];
  const set = {
    assignment_id: "a",
    user: lena,
    origin: null,
    stage: "annotate" as const,
    state: "submitted" as const,
    is_final: true,
    submitted_at: null,
    active_ms: 0,
    annotations: [mark("car"), mark("bus")],
  };
  expect(history(events, [set]).map((t) => t.text)).toEqual([
    "Lena brought in its labels",
    "Ji-woo labeled it elsewhere",
    "Lena submitted labels after 2 min",
    "More people were asked, because the first ones disagreed",
    "Ji-woo sent it back",
    "Lena submitted 2 labels after 3 min",
    "Ji-woo accepted it",
  ]);
});

test("answers use the words of the question", () => {
  const ask = (type: "select" | "preference" | "ranking") => ({
    id: "q",
    title: "Q",
    type,
    options: [{ id: "a", name: "Angry" }],
  });
  expect(answerText(ask("select"), "a")).toBe("Angry");
  expect(answerText(ask("preference"), -3)).toBe("First is much better");
  expect(answerText(ask("preference"), 1)).toBe("Second is slightly better");
  expect(answerText(ask("ranking"), [["a", "b"], ["c"]])).toBe("a = b, then c");
  expect(answerText(undefined, false)).toBe("No");
});

test("labels are counted by class in the order of the schema", () => {
  const schema = {
    classes: [
      { id: "car", name: "Car", color: "#111111", kinds: ["bbox" as const] },
      { id: "bus", name: "Bus", color: "#222222", kinds: ["bbox" as const] },
    ],
    questions: [{ id: "ok", title: "Correct?", type: "boolean" as const }],
  };
  const say = (value: boolean) => mark("ok", { kind: "answer", data: { value } });
  const labels = [mark("bus"), mark("car"), mark("car"), say(true), say(true), say(false)];
  const { marks, answers } = summarize(labels, schema);
  expect(marks.map((m) => [m.name, m.count])).toEqual([
    ["Car", 2],
    ["Bus", 1],
  ]);
  expect(answers).toEqual([{ id: "ok", title: "Correct?", text: "Yes (2), No" }]);
});

test("people see how the tasks fall on them before they are assigned", () => {
  expect(shares(200, 1, 3)).toBe("66 or 67 tasks for each of 3 people.");
  expect(shares(200, 2, 3)).toBe(
    "133 or 134 tasks for each of 3 people. Each task goes to 2 of them.",
  );
  expect(shares(5, 2, 1)).toBe("5 tasks for one person.");
  expect(shares(2, 1, 3)).toBe("2 tasks for 3 people. Some get none.");
});

test("the result says what did not change", () => {
  expect(said("reopen", 14, {})).toBe("Opened 14 tasks again");
  expect(said("assign", 1, { todo: 3 })).toBe(
    "Assigned 1 task. 3 had no free place for these people.",
  );
  expect(said("unassign", 2, { done: 30 })).toBe(
    "Took back 2 tasks. 30 are submitted already and keep their labels. Open them again to change them.",
  );
  expect(said("accept", 2, { todo: 1, gold: 2 })).toBe(
    "Accepted 2 tasks. 1 is still to label. 2 have a known answer.",
  );
  expect(said("move", 1, { todo: 2, done: 3 })).toBe("Moved 1 task. 5 were in this batch already.");
});

test("opening tasks again says whose labels come back, and what somebody new starts from", () => {
  expect(whenReopened(3, 0, 1, 0)).toBe(
    "The people who labeled them get their own labels back to correct, without what a reviewer changed. Where somebody is no longer in the project, somebody else goes on from their labels. To keep the final labels and have them corrected, choose Send to review instead.",
  );
  expect(whenReopened(3, 2, 5, 0)).toContain("somebody else starts from nothing.");
  expect(whenReopened(3, 2, 5, 0)).toContain("instead. Skipped tasks go to anybody.");
  expect(whenReopened(0, 2, 1, 0)).toBe("Skipped tasks go to anybody.");
  expect(whenReopened(3, 0, 2, 3)).toBe(
    "They go to more people, until 2 have labeled each. What others submitted stays as it is.",
  );
  expect(whenReopened(3, 0, 2, 1)).toContain("1 of them goes to more people");
  expect(whenReopened(3, 0, 2, 1)).toContain("Of the rest, the people who labeled them get");
});

test("skipping says that a review is lost only when there can be one", () => {
  expect(whenSkipped(1, 0)).toBe(
    "Nobody gets it any more. What people labeled so far is kept. You can open it again later.",
  );
  expect(whenSkipped(4, 2)).toContain("but a review that somebody has begun is not.");
});

test("a gold task that was finished before is finished again", () => {
  expect(whenNotGold({ completed_at: "2026-12-01T10:00:00Z" })).toContain("the task is done");
  expect(whenNotGold({ completed_at: null })).toContain("still to label");
});
