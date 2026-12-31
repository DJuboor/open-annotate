import { describe, expect, it } from "vitest";
import type { AuditEvent } from "../happened";
import { byDay, dayName } from "./days";

const event = (id: string, at: string, action: string, actor = "a@b.c") =>
  ({ id, created_at: at, action, actor }) as AuditEvent;

describe("byDay", () => {
  it("tells what somebody did several times in a row once, within a day", () => {
    const days = byDay(
      [
        event("1", "2026-03-04T10:00:00", "export"),
        event("2", "2026-03-04T09:00:00", "export"),
        event("3", "2026-03-04T08:00:00", "export", "x@b.c"),
        event("4", "2026-03-04T07:00:00", "sign in"),
        event("5", "2026-03-04T06:00:00", "export"),
        event("6", "2026-03-03T23:00:00", "export"),
      ],
      (e) => e.action,
    );
    expect(days.map((d) => d.runs.map((r) => r.map((e) => e.id).join()))).toEqual([
      ["1,2", "3", "4", "5"],
      ["6"],
    ]);
  });
});

it("names the last two days", () => {
  const now = new Date("2026-03-04T10:00:00");
  expect(dayName(new Date("2026-03-04T00:00:00"), now)).toBe("Today");
  expect(dayName(new Date("2026-03-03T00:00:00"), now)).toBe("Yesterday");
  expect(dayName(new Date("2025-12-31T00:00:00"), now)).toContain("2025");
});
