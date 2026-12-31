import { expect, test, vi } from "vitest";
import { decisionsOn } from "./decided";
import type { DoubtTask } from "./doubts";

vi.mock("@/shell/me", () => ({})); // it reads the storage of the browser

const task = (task_id: string, proposed: unknown, target: string | null = null) =>
  ({ task_id, question_id: "kind", target, proposed }) as DoubtTask;
const kept = (more: object) => ({ doubt: "d", question: "kind", target: null, ...more });

test("what somebody decided comes before what most people said", () => {
  const tasks = [task("a", "river"), task("b", "river"), task("c", "river"), task("d", null)];
  const found = decisionsOn(tasks, {
    a: kept({ value: "highway" }),
    b: kept({ isOpen: true }), // taken back, so nothing is decided about it
  });
  expect([...found]).toEqual([
    ["a", "highway"],
    ["c", "river"],
  ]);
});

test("a decision counts only for the question it was made about", () => {
  const found = decisionsOn([task("a", "river", "messages/2"), task("b", null)], {
    a: kept({ value: "highway" }),
    b: kept({ value: null }), // no answer is an answer, too
  });
  expect([...found]).toEqual([
    ["a", "river"],
    ["b", null],
  ]);
});
