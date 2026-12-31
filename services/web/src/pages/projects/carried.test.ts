import { expect, test } from "vitest";
import { filterIn, othersInWords, withoutOthers } from "./carried";

test("a selection from a dataset is kept, and what the page cannot edit is said in words", () => {
  const filter = filterIn(
    JSON.stringify({ tags: ["night"], numbers: { speed: [30, null] }, used: false }),
  );
  expect(othersInWords(filter)).toBe("speed from 30, in no project");
  expect(withoutOthers(filter)).toEqual({ tags: ["night"] });
  expect(othersInWords({ tags: ["night"] })).toBe("");
  expect(filterIn("{broken")).toEqual({});
});
