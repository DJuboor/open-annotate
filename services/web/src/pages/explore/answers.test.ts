import { expect, test, vi } from "vitest";
import type { Schemas } from "@/api/client";
import { answersFor } from "./answers";
import type { DoubtTask } from "./doubts";

vi.mock("@/shell/me", () => ({})); // it reads the storage of the browser

const read = (value: string) => (/^[[\d]/.test(value) ? JSON.parse(value) : value);
/** A task with how many people gave each answer. */
const task = (votes: Record<string, number>, more: Partial<DoubtTask> = {}) =>
  ({
    ...{ question_id: "q", target: null, silent: 0, proposed: null, suggested: null },
    said: Object.entries(votes).map(([text, count]) => ({
      ...{ question_id: "q", target: null, value: read(text), text, count, people: [] },
    })),
    ...more,
  }) as unknown as DoubtTask;
const asks = (more: object) => ({ id: "q", title: "?", ...more }) as Schemas["Question"];
const named = (ids: string[]) => ids.map((id) => ({ id, name: id }));
const keysOf = (...given: Parameters<typeof answersFor>) =>
  answersFor(...given).map((a) => `${a.key} ${a.name}`);

test("an answer has the place and the key that it has in the editor", () => {
  const urgency = asks({ type: "rating", min: 1, max: 5 });
  expect(keysOf(task({ "2": 3, "1": 1 }), urgency, undefined)).toEqual(["1 1", "2 2"]);
  const land = asks({ type: "select", options: named(["farm", "river", "road", "harbor"]) });
  const sides = [{ value: "harbor" }, { value: "river" }] as Parameters<typeof answersFor>[2];
  const looks = task({ harbor: 2, road: 1 }, { suggested: "river" });
  expect(keysOf(looks, land, sides)).toEqual(["2 river", "3 road", "4 harbor"]);
});

test("what has no key in the editor gets one that means nothing else there", () => {
  const several = asks({ type: "multiselect", options: named(["wet", "dry"]) });
  const votes = task({ '["dry"]': 1, '["wet","dry"]': 1 }, { silent: 1 });
  expect(answersFor(votes, several, undefined).map((a) => a.key)).toEqual(["2", "a", "b"]);
  expect(keysOf(task({ one: 1, two: 1 }), asks({ type: "text" }), undefined)).toEqual([
    "1 one",
    "2 two",
  ]);
});
