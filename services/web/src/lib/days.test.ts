import { expect, test } from "vitest";
import { daysInWords, momentsInWords, momentsOf } from "./days";

test("both days that somebody chose are in the time, in the clock of this computer", () => {
  const { since, until } = momentsOf("2026-12-21..2026-12-27");
  expect(new Date(since!)).toEqual(new Date(2026, 11, 21));
  expect(new Date(until!)).toEqual(new Date(2026, 11, 28));
  expect(momentsOf("..2026-12-27")).toEqual({ until });
  expect(momentsInWords(since, until)).toBe(daysInWords("2026-12-21..2026-12-27"));
  expect(momentsOf("x..y")).toEqual({});
});

test("this month begins on its first day", () => {
  const now = new Date(2026, 11, 30, 15).getTime();
  expect(momentsOf("this-month", now)).toEqual({ since: new Date(2026, 11, 1).toISOString() });
});

test("days are told as short as they can be", () => {
  const year = new Date().getFullYear();
  expect(daysInWords(`${year}-12-21..${year}-12-27`)).toBe("Dec 21 to 27");
  expect(daysInWords(`${year}-11-30..${year}-12-27`)).toBe("Nov 30 to Dec 27");
  expect(daysInWords(`${year}-12-21..${year}-12-21`)).toBe("Dec 21");
  expect(daysInWords(`${year}-12-21..`)).toBe("since Dec 21");
  expect(daysInWords("14d")).toBe("In the last 14 days");
  expect(daysInWords("last week")).toBe("last week");
});
