import type { Schemas } from "@/api/client";

type Urgent = Pick<Schemas["MyWork"], "priority" | "due_at">;
const dueIn = ({ due_at }: Urgent) => (due_at ? new Date(due_at).getTime() : Number.MAX_VALUE);

/** The highest priority comes first, and among the same ones what is due first. */
export const byUrgency = (a: Urgent, b: Urgent): number =>
  b.priority - a.priority || dueIn(a) - dueIn(b);

type Project = Pick<Schemas["ProjectOut"], "id" | "created_at">;
type Activity = Schemas["ProjectActivity"];

const DAY = 86_400_000;
const dayOf = (time: number) => Math.floor(time / DAY);

/**
 * Projects where people worked last come first; a new one counts as worked on when it was made.
 * Within a day the oldest is first, so rows stay where they are while samples arrive.
 */
export function byActivity<T extends Project>(
  projects: T[],
  activity: Activity[],
  now = Date.now(),
): T[] {
  const lastDay = new Map(
    activity.map(({ project_id, days }) => {
      const last = days.findLastIndex((n) => n > 0);
      return [project_id, dayOf(now) - (days.length - 1 - last)];
    }),
  );
  const created = (p: T) => new Date(p.created_at).getTime();
  const day = (p: T) => Math.max(lastDay.get(p.id) ?? 0, dayOf(created(p)));
  return [...projects].sort((a, b) => day(b) - day(a) || created(a) - created(b));
}
