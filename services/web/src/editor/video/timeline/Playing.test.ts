import { expect, it } from "vitest";
import { frameOf } from "./Playing";

it("reads a number as a frame, and a time by its colon or point", () => {
  expect(frameOf("250", 25)).toBe(250);
  expect(frameOf("10.0", 25)).toBe(250);
  expect(frameOf("1:02.5", 30)).toBe(1875);
  expect(frameOf("", 25)).toBeNull();
  expect(frameOf("soon", 25)).toBeNull();
});
