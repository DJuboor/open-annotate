import { ago, count, date } from "@/lib/format";

export const isOverdue = (due: string, now = Date.now()): boolean => new Date(due).getTime() < now;

/** "due tomorrow", "due Jan 14, 2027", "was due 2 days ago" */
export function dueText(due: string, now = Date.now()): string {
  if (isOverdue(due, now)) return `was due ${ago(due, now)}`;
  const isSoon = new Date(due).getTime() - now < 7 * 86_400_000;
  return `due ${isSoon ? ago(due, now) : date(due)}`;
}

/** "priority 10", or nothing for the usual one. */
export const priorityText = (priority: number): string | false =>
  priority !== 0 && `priority ${count(priority)}`;
