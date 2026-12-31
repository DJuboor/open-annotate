/** The audit log by days, with what somebody did several times in a row told once. */
import { LOCALE } from "@/lib/format";
import type { AuditEvent } from "../happened";

/** Entries that say the same, the newest first. */
export type Run = AuditEvent[];

export interface Day {
  /** Midnight, where the person is. */
  date: Date;
  runs: Run[];
}

/** says gives the sentence of an entry: only entries with the same one are told together. */
export function byDay(events: AuditEvent[], says: (event: AuditEvent) => string): Day[] {
  const days: Day[] = [];
  let before = "";
  for (const event of events) {
    const date = new Date(event.created_at);
    date.setHours(0, 0, 0, 0);
    let day = days.at(-1);
    if (day?.date.getTime() !== date.getTime()) {
      day = { date, runs: [] };
      days.push(day);
      before = "";
    }
    const said = `${event.actor}: ${says(event)}`;
    if (said === before) day.runs.at(-1)!.push(event);
    else day.runs.push([event]);
    before = said;
  }
  return days;
}

/** "Today", "Yesterday", or the date with its weekday. */
export function dayName(date: Date, now = new Date()): string {
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const ago = Math.round((today.getTime() - date.getTime()) / 86_400_000);
  if (ago === 0) return "Today";
  if (ago === 1) return "Yesterday";
  const year = date.getFullYear() === today.getFullYear() ? undefined : "numeric";
  return date.toLocaleDateString(LOCALE, {
    weekday: "long",
    month: "long",
    day: "numeric",
    year,
  });
}
