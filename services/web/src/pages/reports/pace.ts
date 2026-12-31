/** Whether somebody needs clearly more or less time for a task than everybody for such tasks. */
import type { Schemas } from "@/api/client";

type Pace = Pick<Schemas["PersonWork"], "submitted" | "task_ms" | "usual_task_ms">;
const ENOUGH = 20; // tasks, before a difference says something

/** "3.1 × as long", or nothing when it is about the same or rests on few tasks. */
export function comparedPace({ submitted, task_ms, usual_task_ms }: Pace): string | null {
  if (submitted < ENOUGH || !task_ms || !usual_task_ms) return null;
  const times = task_ms / usual_task_ms;
  if (times > 0.5 && times < 1.5) return null;
  return `${times.toFixed(1)} × as long`;
}
