import { afterEach, expect, test, vi } from "vitest";
import { aboutDays, dayOf, daysSince, endOfDay, toDueDate, willBeLate } from "./dates";

afterEach(() => void vi.useRealTimers());

test("a due date survives the way to the server and back", () => {
  expect(dayOf(endOfDay("2026-12-31"))).toBe("2026-12-31");
});

test("late counts days of the calendar, not hours", () => {
  const now = new Date(2026, 11, 26, 0, 30);
  expect(daysSince(endOfDay("2026-12-26"), now)).toBe(0);
  expect(daysSince(endOfDay("2026-12-25"), now)).toBe(1);
  expect(daysSince(endOfDay("2026-12-27"), now)).toBe(-1);
});

test("a project will be late when its last due date is before the day it is done", () => {
  const now = +new Date(2026, 11, 30, 12);
  const late = (due_at: string | null, all_due_at: string | null, done_on: string | null) =>
    willBeLate({ due_at, all_due_at, done_on }, now);
  const [soon, later] = [endOfDay("2027-01-05"), endOfDay("2027-02-10")];
  expect(late(soon, soon, "2027-02-26")).toBe(52);
  expect(late(soon, later, "2027-02-08")).toBe(0);
  expect(late(soon, null, "2027-02-26")).toBe(0);
  expect(late(soon, soon, null)).toBe(0);
  expect(late(endOfDay("2026-12-29"), soon, "2027-02-26")).toBe(0);
  expect([1, 13, 52, 100].map(aboutDays)).toEqual([
    "about 1 day",
    "about 13 days",
    "about 7 weeks",
    "about 3 months",
  ]);
});

test("a day is only in time while no due date has passed", () => {
  vi.useFakeTimers({ now: new Date(2026, 11, 30, 12) });
  const [soon, later] = [endOfDay("2027-01-05"), endOfDay("2027-02-10")];
  const past = endOfDay("2026-09-23");
  const said = (due_at: string, all_due_at: string) =>
    toDueDate({ due_at, all_due_at, done_on: "2027-01-29" });
  expect(said(soon, later)).toBe(", in time for the due date, Feb 10, 2027");
  expect(said(soon, soon)).toBe(", about 3 weeks after the due date, Jan 5, 2027");
  expect(said(past, later)).toBe(". The first batch was due Sep 23");
  expect(said(past, past)).toBe(". It was due Sep 23");
});
