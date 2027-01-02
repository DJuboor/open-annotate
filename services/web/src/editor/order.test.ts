import { describe, expect, it } from "vitest";
import { follow, linksOf, stepsOf } from "./order";
import type { Label } from "./types";

function chain(...clicks: [string, string][]) {
  const labels = new Map<string, Label>();
  for (const [before, after] of clicks)
    follow(
      {
        get: (id) => labels.get(id),
        put: (l) => void labels.set(l.id, l),
        remove: (id) => void labels.delete(id),
      },
      new Map(labels),
      "next",
      before,
      after,
    );
  return Object.fromEntries(stepsOf(linksOf(labels.values(), "next")));
}

describe("follow", () => {
  it("numbers blocks in the order they were clicked", () => {
    expect(chain(["a", "b"], ["b", "c"])).toEqual({ a: 1, b: 2, c: 3 });
  });
  it("replaces an older order", () => {
    expect(chain(["a", "c"], ["c", "b"], ["a", "b"], ["b", "c"])).toEqual({ a: 1, b: 2, c: 3 });
  });
  it("moves one block and keeps the others in order, wherever it stood", () => {
    const page: [string, string][] = [["a", "b"], ["b", "c"], ["c", "d"]]; // biome-ignore format: one line
    expect(chain(...page, ["c", "b"])).toEqual({ a: 1, c: 2, b: 3, d: 4 });
    expect(chain(...page, ["a", "c"])).toEqual({ a: 1, c: 2, b: 3, d: 4 });
    expect(chain(...page, ["d", "a"])).toEqual({ b: 1, c: 2, d: 3, a: 4 });
    expect(chain(...page, ["a", "d"])).toEqual({ a: 1, d: 2, b: 3, c: 4 });
  });
  it("joins two chains", () => {
    expect(chain(["a", "b"], ["c", "d"], ["b", "c"])).toEqual({ a: 1, b: 2, c: 3, d: 4 });
  });
});
