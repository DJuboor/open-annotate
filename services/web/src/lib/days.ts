/**
 * The days that a list is narrowed down to, as the address keeps them: "7d" is the last seven days,
 * "2026-01-31..2026-02-02" both days and the one between. They are days of whoever looks.
 */
import { date, dateRange, dateTime } from "./format";

export const DAYS: Record<string, string> = {
  "1d": "In the last day",
  "7d": "In the last 7 days",
  "30d": "In the last 30 days",
  "this-month": "This month",
};
const DAY = 86_400_000;

/** From when until before when these days are. What is not limited, or no day, is left out. */
export function momentsOf(
  written: string | null,
  now = Date.now(),
): { since?: string; until?: string } {
  const days = written?.match(/^(\d+)d$/)?.[1];
  if (days) return { since: new Date(now - Number(days) * DAY).toISOString() };
  const today = new Date(now);
  if (written === "this-month")
    return { since: new Date(today.getFullYear(), today.getMonth(), 1).toISOString() };
  const [from, to] = written?.split("..") ?? [];
  const start = from ? new Date(`${from}T00:00`) : null;
  const end = to ? new Date(`${to}T00:00`) : null;
  end?.setDate(end.getDate() + 1);
  return {
    ...(start && !Number.isNaN(+start) && { since: start.toISOString() }),
    ...(end && !Number.isNaN(+end) && { until: end.toISOString() }),
  };
}

export function daysInWords(written: string): string {
  if (DAYS[written]) return DAYS[written];
  const days = written.match(/^(\d+)d$/)?.[1];
  if (days) return `In the last ${days} days`;
  // Somebody can write anything into an address.
  if (!Object.keys(momentsOf(written)).length) return written;
  const [from, to] = written.split("..").map((d) => d && `${d}T00:00`);
  if (from && to) return dateRange(from, to);
  return from ? `since ${date(from)}` : `until ${date(to!)}`;
}

/** The same of moments that somebody noted, which can also be in the middle of a day. */
export function momentsInWords(since?: string | null, until?: string | null): string {
  const isMidnight = (moment?: string | null) => !moment || !(+dayOf(moment) - Date.parse(moment));
  if (isMidnight(since) && isMidnight(until)) {
    const last = until ? dayOf(until) : null;
    last?.setDate(last.getDate() - 1);
    const [from, to] = [since && dayOf(since).toISOString(), last?.toISOString()];
    if (from && to) return dateRange(from, to);
    return from ? `since ${date(from)}` : `until ${date(to!)}`;
  }
  return [since && `since ${dateTime(since)}`, until && `until ${dateTime(until)}`]
    .filter(Boolean)
    .join(" ");
}

function dayOf(moment: string): Date {
  const day = new Date(moment);
  day.setHours(0, 0, 0, 0);
  return day;
}
