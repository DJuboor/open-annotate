import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { difference, lookalike, nextColors, TOO_CLOSE } from "./colors";

test("thirty classes can all be told apart, also with color blindness", () => {
  const colors = nextColors([], 30);
  const pairs = colors.flatMap((a, i) => colors.slice(i + 1).map((b) => difference(a, b)));
  expect(colors[0]).toBe("#0072B2");
  expect(Math.min(...pairs)).toBeGreaterThan(TOO_CLOSE * 0.6);
});

test("a new color differs from those in use, whatever they are", () => {
  const [next] = nextColors(["#0072b2", "#E69F00", null, "blue"], 1);
  expect(next).toBe("#009E73");
  const [one, two] = nextColors(["#FF0000"], 2);
  expect(difference(one!, "#FF0000")).toBeGreaterThan(0.1);
  expect(difference(one!, two!)).toBeGreaterThan(0.1);
});

test("more classes than colors still get one each", () => {
  expect(nextColors([], 1200)).toHaveLength(1200);
});

/** Given what the server chooses for classes from files, the web app chooses the same. */
test("chooses the same colors as the server", () => {
  const file = "../api/tests/files/class_colors.json";
  const cases: { used: string[]; colors: string[] }[] = JSON.parse(readFileSync(file, "utf8"));
  for (const { used, colors } of cases) expect(nextColors(used, colors.length)).toEqual(colors);
});

test("red and green look alike to some people", () => {
  const green = { name: "Tree", color: "#6B8E23" };
  expect(lookalike("#A67B1F", [green, { name: "Sky", color: "#56B4E9" }])).toBe(green);
  expect(lookalike("#0072B2", [green])).toBeNull();
});
