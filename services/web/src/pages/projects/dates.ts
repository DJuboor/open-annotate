/** Due dates are days in the calendar of whoever looks at them. */
import type { Schemas } from "@/api/client";
import { date, plural } from "@/lib/format";

const DAY = 86_400_000;

/** The end of the day that a date field names, as the server wants it. */
export const endOfDay = (day: string): string => new Date(`${day}T23:59:59`).toISOString();

/** The day of a moment, as a date field wants it. */
export function dayOf(moment: string | Date): string {
  const d = new Date(moment);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

/** How many days ago the day of a moment was: 0 today, 1 yesterday, negative when it is to come. */
export function daysSince(moment: string, now = new Date()): number {
  const noon = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate(), 12).getTime();
  return Math.round((noon(now) - noon(new Date(moment))) / DAY);
}

type Expected = Pick<Schemas["ProjectOut"], "due_at" | "all_due_at" | "done_on">;

/**
 * How many days after its due date a project is done at the pace of the last days. 0 when it is in
 * time, when nobody can tell, and when it is late already, which says more.
 */
export function willBeLate({ due_at, all_due_at, done_on }: Expected, now = Date.now()): number {
  if (!due_at || !all_due_at || !done_on || Date.parse(due_at) < now) return 0;
  return Math.max(0, Math.round((Date.parse(done_on) - Date.parse(dayOf(all_due_at))) / DAY));
}

/** How the day on which all will be done lies to the due dates, as the end of a sentence. */
export function toDueDate({ due_at, all_due_at, done_on }: Expected, now = Date.now()): string {
  if (due_at && Date.parse(due_at) < now) {
    return `. ${due_at === all_due_at ? "It" : "The first batch"} was due ${date(due_at)}`;
  }
  if (!all_due_at || !done_on) return "";
  const late = willBeLate({ due_at, all_due_at, done_on }, now);
  const when = late ? `${aboutDays(late)} after` : "in time for";
  return `, ${when} the due date, ${date(all_due_at)}`;
}

/** "about 7 weeks", as exact as a guess can be. */
export function aboutDays(days: number): string {
  const about =
    days < 14
      ? plural(days, "day")
      : days < 61
        ? plural(Math.round(days / 7), "week")
        : plural(Math.round(days / 30.4), "month");
  return `about ${about}`;
}
