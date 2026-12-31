/** Periods for reports: "last month", or two days somebody chose. They are days of whoever looks. */
import { useMemo } from "react";
import { useAddress } from "./address";

export const PRESETS = {
  today: "Today",
  yesterday: "Yesterday",
  "this-week": "This week",
  "last-week": "Last week",
  week: "Last 7 days",
  month: "Last 30 days",
  quarter: "Last 90 days",
  "this-month": "This month",
  "last-month": "Last month",
  "this-year": "This year",
} as const;
export type Preset = keyof typeof PRESETS;

export interface Period {
  /** The first and the last day, both included, such as "2026-12-01". */
  since: string;
  until: string;
  preset: Preset | null;
}

const text = (year: number, month: number, day: number): string => {
  const it = new Date(year, month, day); // also for the 0th of a month, or the 40th
  const parts = [it.getFullYear(), it.getMonth() + 1, it.getDate()];
  return parts.map((n) => `${n}`.padStart(2, "0")).join("-");
};

/** Which day it is here, or was some days ago, as the server writes it: "2026-12-31". */
export const dayHere = (ago = 0, now = new Date()): string =>
  text(now.getFullYear(), now.getMonth(), now.getDate() - ago);

/** The days a preset means today. */
export function daysOf(preset: Preset, now = new Date()): { since: string; until: string } {
  const [year, month] = [now.getFullYear(), now.getMonth()];
  const back = (days: number) => dayHere(days - 1, now);
  const until = back(1);
  const inWeek = ((now.getDay() + 6) % 7) + 1; // 1 is Monday
  switch (preset) {
    case "today":
      return { since: until, until };
    case "yesterday":
      return { since: back(2), until: back(2) };
    case "this-week":
      return { since: back(inWeek), until };
    case "last-week":
      return { since: back(inWeek + 7), until: back(inWeek + 1) };
    case "week":
      return { since: back(7), until };
    case "month":
      return { since: back(30), until };
    case "quarter":
      return { since: back(90), until };
    case "this-month":
      return { since: text(year, month, 1), until };
    case "last-month":
      return { since: text(year, month - 1, 1), until: text(year, month, 0) };
    case "this-year":
      return { since: text(year, 0, 1), until };
  }
}

const isDay = (value: string | null): value is string =>
  !!value && /^\d{4}-\d\d-\d\d$/.test(value) && !Number.isNaN(Date.parse(value));

/** The period in the address, so a report can be sent to somebody. */
export function usePeriod(fallback: Preset = "month"): Period & { set: (p: Period) => void } {
  const { one, set } = useAddress();
  const [preset, since, until] = [one("period"), one("since"), one("until")];
  return useMemo(() => {
    const known = preset && preset in PRESETS ? (preset as Preset) : null;
    const chosen: Period =
      isDay(since) && isDay(until) && since <= until
        ? { since, until, preset: null }
        : { ...daysOf(known ?? fallback), preset: known ?? fallback };
    return {
      ...chosen,
      set: (p) =>
        set(
          p.preset
            ? { period: p.preset, since: null, until: null }
            : { period: null, since: p.since, until: p.until },
        ),
    };
  }, [preset, since, until, fallback, set]);
}
