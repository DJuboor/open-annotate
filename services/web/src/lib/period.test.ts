import { describe, expect, it } from "vitest";
import { daysOf } from "./period";

describe("daysOf", () => {
  it("counts today as one of the last days", () => {
    const now = new Date(2026, 11, 26, 23, 30);
    expect(daysOf("week", now)).toEqual({ since: "2026-12-20", until: "2026-12-26" });
  });
  it("knows how long the last month was, also across a new year", () => {
    const last = (...now: [number, number, number]) => daysOf("last-month", new Date(...now));
    expect(last(2024, 2, 31)).toEqual({ since: "2024-02-01", until: "2024-02-29" });
    expect(last(2027, 0, 1)).toEqual({ since: "2026-12-01", until: "2026-12-31" });
  });
  it("begins a week on Monday, also when today is Sunday", () => {
    const monday = new Date(2026, 11, 28, 8);
    expect(daysOf("today", monday)).toEqual({ since: "2026-12-28", until: "2026-12-28" });
    expect(daysOf("yesterday", monday)).toEqual({ since: "2026-12-27", until: "2026-12-27" });
    expect(daysOf("this-week", monday)).toEqual({ since: "2026-12-28", until: "2026-12-28" });
    expect(daysOf("last-week", monday)).toEqual({ since: "2026-12-21", until: "2026-12-27" });
    const sunday = new Date(2026, 11, 27, 8);
    expect(daysOf("this-week", sunday)).toEqual({ since: "2026-12-21", until: "2026-12-27" });
    expect(daysOf("last-week", sunday)).toEqual({ since: "2026-12-14", until: "2026-12-20" });
  });
});
