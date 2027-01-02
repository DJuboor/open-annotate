import { expect, it } from "vitest";
import { Scale } from "./axis";
import type { Axis } from "./copy";

const axis = (part: Partial<Axis>): Scale =>
  new Scale({ kind: "time", start: 0, ms: 1000, utc: false, ...part } as Axis);

it("writes times since the start in seconds, minutes and hours", () => {
  const scale = axis({ unit: "s", start: 30 });
  expect(scale.ticks(0, 4000, 900).map((t) => t.text)).toEqual([
    "0:30",
    "0:31",
    "0:32",
    "0:33",
    "0:34",
  ]);
  expect(scale.ticks(0, 0.5, 0.18).map((t) => t.text)).toEqual([
    "0:30.0000",
    "0:30.0002",
    "0:30.0004",
  ]);
  expect(scale.length(83_000)).toBe("1:23 min");
});

it("puts the lines for dates at round times of the day, and names the day at midnight", () => {
  const scale = axis({ kind: "date", epoch_ms: Date.UTC(2026, 2, 3, 23, 50) });
  const ticks = scale.ticks(0, 20 * 60_000, 4 * 60_000);
  expect(ticks.map((t) => t.text)).toEqual(["23:50", "23:55", "Mar 4", "00:05", "00:10"]);
  expect(ticks[2]).toMatchObject({ ms: 600_000, strong: true });
});

it("names months and years when a recording lasts for long", () => {
  const scale = axis({ kind: "date", epoch_ms: Date.UTC(2006, 11, 16, 17, 24) });
  const day = 86_400_000;
  const ticks = scale.ticks(0, 500 * day, 70 * day);
  expect(ticks.map((t) => t.text)).toEqual(["Jan 2007", "Apr", "Jul", "Oct", "Jan 2008", "Apr"]);
  expect(ticks[0]!.ms).toBe(Date.UTC(2007, 0, 1) - Date.UTC(2006, 11, 16, 17, 24));
  expect(scale.between(0, 2.5 * day, 1000)).toBe("Dec 16, 17:24:00 to Dec 19, 05:24:00");
});

it("keeps the numbers and the unit of an axis that is no time", () => {
  const scale = axis({ kind: "number", name: "Wavelength", unit: "nm", start: 400, ms: 1000 });
  expect(scale.title).toBe("Wavelength, nm");
  expect(scale.ticks(0, 100_000, 40_000).map((t) => t.text)).toEqual(["400", "450", "500"]);
  expect(scale.full(112_500, 100)).toBe("512.5 nm");
  expect(scale.length(2500)).toBe("2.5 nm");
  expect(scale.read("512.5", 0, 200_000)).toBe(112_500);
  expect(scale.read("300", 0, 200_000)).toBeNull();
});

it("shows the time of the day when the file says when it began, and goes to a time", () => {
  const night = { kind: "time", start: 0, ms: 1000, utc: false, clock_ms: 82_020_000 } as Axis;
  const clock = new Scale(night, true);
  const ticks = clock.ticks(0, 5_400_000, 1_500_000);
  expect(ticks.map((t) => t.text)).toEqual(["23:00", "23:30", "00:00"]);
  expect(clock.at(0, 1000)).toBe("22:47:00");
  const long = 8 * 3_600_000;
  expect(clock.read("22:50", 0, long)).toBe(180_000);
  expect(clock.read("1:00:30", 0, long)).toBe(7_980_000 + 30_000);
  expect(clock.read("12:00", 0, long)).toBeNull();
  const elapsed = new Scale(night, false);
  expect(elapsed.at(0, 1000)).toBe("0:00");
  expect(elapsed.read("2:30", 0, long)).toBe(150_000);
  expect(elapsed.read("never", 0, long)).toBeNull();
});
