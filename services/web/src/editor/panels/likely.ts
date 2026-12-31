/** What an item probably has, where there are too many classes or answers to look through. */
import { useEffect } from "react";
import { api } from "@/api/client";
import { useEditor, useSession } from "../context";

/** With more than this, the likely ones stand before all others. The server has the same number. */
export const TOO_MANY = 100;
/** How many stand there, with the digits from 1. */
export const LIKELY = 8;

const NOTHING = { classes: [] as string[], options: {} as Record<string, string[]> };

/** Empty until the server has said it, and where it cannot. Nothing waits for it. */
export function useLikely() {
  const { task, label_schema, work } = useEditor((s) => s.workspace);
  const readOnly = useEditor((s) => s.readOnly);
  const lists = [label_schema.classes, ...(label_schema.questions ?? []).map((q) => q.options)];
  const { data } = api.useQuery(
    "get",
    "/tasks/{task_id}/likely",
    { params: { path: { task_id: task.id } } },
    {
      enabled: !!work && !readOnly && lists.some((l) => (l?.length ?? 0) > TOO_MANY),
      staleTime: Infinity,
    },
  );
  return data ?? NOTHING;
}

/**
 * The first class of the label schema is chosen only because nobody has chosen one. Among so many
 * it is hardly ever right, so the likeliest takes its place, unless something has that class.
 */
export function useLikelyChosen(): void {
  const session = useSession();
  const [first] = useLikely().classes;
  useEffect(() => {
    const { activeClass, labels, selected, workspace } = session.state;
    const usual = workspace.label_schema.classes?.find((c) => c.kinds.length)?.id;
    if (!first || activeClass !== usual || selected.size) return;
    if (![...labels.values()].some((l) => l.class_id === usual)) session.pickClass(first);
  }, [first, session]);
}

/**
 * The likely ones, with those in use that are not among them in place of the last that are not
 * used. So everything in use stands here, and nothing moves when something is used.
 */
export function withUsed(likely: readonly string[], used: ReadonlySet<string>): string[] {
  const front = likely.slice(0, LIKELY);
  let at = front.length - 1;
  for (const id of used) {
    if (front.includes(id)) continue;
    while (at >= 0 && used.has(front[at]!)) at--;
    if (at < 0) break;
    front[at--] = id;
  }
  return front;
}
