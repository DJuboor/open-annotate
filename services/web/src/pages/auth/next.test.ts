import { expect, test } from "vitest";
import { safeNext } from "./next";

test("only addresses of this app are followed after signing in", () => {
  expect(safeNext("/tasks/1?stage=review&queue#top")).toBe("/tasks/1?stage=review&queue#top");
  for (const bad of [
    null,
    "",
    "projects",
    "https://evil.example",
    "//evil.example",
    "/\\evil.example",
    "/\t/evil.example",
    "javascript:alert(1)",
    "/sign-in?next=/sign-in",
  ]) {
    expect(safeNext(bad)).toBe("/");
  }
});
