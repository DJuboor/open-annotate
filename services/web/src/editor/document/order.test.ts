import { describe, expect, it } from "vitest";
import type { Label } from "../types";
import { follow, linksOf, stepsOf } from "./order";

function chain(...clicks: [string, string][]) {
  const labels = new Map<string, Label>();
  const answers = clicks.map(([before, after]) =>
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
    ),
  );
  return { answers, steps: Object.fromEntries(stepsOf(linksOf(labels.values(), "next"))) };
}

describe("follow", () => {
  it("numbers blocks in the order they were clicked", () => {
    expect(chain(["a", "b"], ["b", "c"]).steps).toEqual({ a: 1, b: 2, c: 3 });
  });
  it("replaces an older order", () => {
    const { steps } = chain(["a", "c"], ["c", "b"], ["a", "b"], ["b", "c"]);
    expect(steps).toEqual({ a: 1, b: 2, c: 3 });
  });
  it("never makes a circle", () => {
    const { answers, steps } = chain(["a", "b"], ["b", "c"], ["c", "a"]);
    expect(answers).toEqual([true, true, false]);
    expect(steps).toEqual({ a: 1, b: 2, c: 3 });
  });
});
