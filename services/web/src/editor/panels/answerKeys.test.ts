import { expect, test } from "vitest";
import { choicesOf, valueOfKey } from "./answerKeys";

const scale = (min: number, max: number) =>
  choicesOf({ type: "rating", min, max }).map(({ name, key }) => [name, key]);

test("on a scale a digit is the step, the minus the lowest one, and 0 stands for 10", () => {
  expect(scale(1, 3)).toEqual([
    ["1", "1"],
    ["2", "2"],
    ["3", "3"],
  ]);
  expect(scale(-1, 1)).toEqual([
    ["−1", "-"],
    ["0", "0"],
    ["1", "1"],
  ]);
  expect(scale(1, 10).at(-1)).toEqual(["10", "0"]);
  expect(scale(0, 10).at(-1)).toEqual(["10", "-"]);
  expect(valueOfKey({ type: "rating", min: 1, max: 5 }, "-")).toBeUndefined();
});

test("a digit counts options, and a long list is found by typing", () => {
  const options = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ id: `o${i + 1}`, name: `Option ${i + 1}` }));
  expect(valueOfKey({ type: "select", options: options(11) }, "0")).toBe("o10");
  expect(choicesOf({ type: "multiselect", options: options(11) }).at(-1)?.key).toBeUndefined();
  expect(valueOfKey({ type: "select", options: options(13) }, "1")).toBeUndefined();
  expect(valueOfKey({ type: "boolean" }, "2")).toBe(false);
  expect(choicesOf({ type: "text" })).toEqual([]);
});
