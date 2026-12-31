import { expect, test, vi } from "vitest";
import { firstName, initials } from "./format";

test("people who are numbered stay apart", () => {
  expect([firstName("Ada Lovelace"), initials("Ada Lovelace")]).toEqual(["Ada", "AL"]);
  expect([firstName("Rater 61"), initials("Rater 61")]).toEqual(["Rater 61", "61"]);
  expect([firstName("Ada"), initials("Ada")]).toEqual(["Ada", "A"]);
});

test.each([
  ["ar-EG", "Dec 29"],
  ["ja", "Dec 29"],
  ["de-DE", "29 Dec"],
  ["en-US", "Dec 29"],
])("sentences stay English in a browser that speaks %s", async (language, day) => {
  vi.stubGlobal("navigator", { language });
  vi.resetModules();
  const { ago, count, date } = await import("./format");
  expect(count(1234)).toBe("1,234");
  expect(ago("2026-12-29T12:00", new Date("2026-12-29T12:05").getTime())).toBe("5 min. ago");
  expect(date(`${new Date().getFullYear()}-12-29T12:00`)).toBe(day);
  vi.unstubAllGlobals();
});
