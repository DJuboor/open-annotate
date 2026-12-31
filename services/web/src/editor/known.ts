/** What is known about a task before its editor is open. */
import { queries, type Schemas } from "@/api/client";

export interface Known {
  name?: string;
  project?: string;
  thumb_url?: string | null;
  /** How a text or a chat begins. */
  preview?: string | null;
}

/** What the lists that are loaded say about a task. */
export function knownOf(taskId: string): Known {
  const held = queries
    .getQueriesData<Schemas["HeldTask"][]>({ predicate: (q) => q.queryKey[1] === "/me/tasks" })
    .flatMap(([, tasks]) => tasks ?? [])
    .find((t) => t.task_id === taskId);
  if (held) return { ...held, name: held.item_key, project: held.project_name };
  const row = queries
    .getQueriesData<{ pages: { items: Schemas["TaskRow"][] }[] }>({
      predicate: (q) => q.queryKey[1] === "/projects/{project_id}/tasks/query",
    })
    .flatMap(([, list]) => list?.pages?.flatMap((p) => p.items) ?? [])
    .find((t) => t.id === taskId);
  return row ? { ...row, name: row.item_key } : {};
}
