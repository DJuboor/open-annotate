import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Asking, roundsOf } from "./asking";

let asked: string[];
let broken: Set<string>;
beforeEach(() => {
  asked = [];
  broken = new Set();
  vi.stubGlobal("fetch", async (request: Request) => {
    const task = request.url.split("/").at(-2)!;
    const { words } = await request.json();
    asked.push(`${task} ${words.join("+")}`);
    if (broken.has(task)) return Response.json({ code: "x", message: "Away" }, { status: 502 });
    const found = [{ n: 1, box: [0, 0, 5, 5], confidence: 0.5 }];
    return Response.json({ found, unknown: [0] });
  });
});
afterEach(() => void vi.unstubAllGlobals());

const classes = [{ words: [{ text: "car" }, { text: "van" }] }, { words: [{ text: "person" }] }];

it("asks for one wording of each class at a time, next to the first ones of the others", async () => {
  const rounds = roundsOf(classes);
  expect(rounds).toEqual([
    ["car", "person"],
    ["van", "person"],
  ]);
  const asking = new Asking("m");
  asking.want(rounds, ["a", "b"], ["car", "person"]);
  expect(asking.found(rounds[0]!, 1, "a")).toBeNull();
  await vi.waitFor(() => expect(asked).toHaveLength(4));
  await vi.waitFor(() => expect(asking.found(rounds[1]!, 1, "b")).not.toBeNull());
  expect(asked.slice(0, 2)).toEqual(["a car+person", "a van+person"]);
  expect(asking.found(rounds[0]!, 1, "a")).toEqual([{ box: [0, 0, 5, 5], confidence: 0.5 }]);
  expect(asking.found(rounds[0]!, 0, "a")).toEqual([]);
  expect(asking.isUnknown(rounds[0]!, 0)).toBe(true);
  // What is known is not asked again.
  asking.want(rounds.slice(0, 1), ["a", "b"], ["car", "person"]);
  expect(asked).toHaveLength(4);
});

it("tries a picture twice, and then only when somebody wants it", async () => {
  broken.add("a");
  const asking = new Asking("m");
  asking.want([["car", "person"]], ["a", "b"], ["car", "person"]);
  await vi.waitFor(() => expect(asking.failures).toBe(1));
  expect(asked).toHaveLength(3);
  expect(asking.problem).toBe("Away");
  broken.clear();
  asking.again();
  await vi.waitFor(() => expect(asking.found(["car", "person"], 1, "a")).not.toBeNull());
  expect(asking.failures).toBe(0);
});
