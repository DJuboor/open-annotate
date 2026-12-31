/**
 * What somebody decided about groups and has not settled yet. It stays in this browser until then,
 * so closing a group, going back, a reload and coming back tomorrow all lead to the same place.
 */
import { useMemo } from "react";
import { create } from "zustand";
import { useMe } from "@/shell/me";
import type { DoubtTask } from "./doubts";

interface Kept {
  /** The group it was decided in. */
  doubt: string;
  /** What was decided, in case the task is about something else by now. */
  question: string | null;
  target: string | null;
  /** Without one, what the task has now is right. */
  value?: unknown;
  /** Somebody took back what is proposed, and has not decided yet. */
  isOpen?: true;
}
/** By the id of the task. */
export type AllKept = Record<string, Kept>;

const useStore = create<Record<string, AllKept>>()(() => ({}));

const read = (key: string): AllKept => JSON.parse(localStorage.getItem(key) ?? "{}");

/** Changes what is stored now, which another tab may have written. */
function change(key: string, by: (kept: AllKept) => AllKept): void {
  const next = by(read(key));
  if (Object.keys(next).length) localStorage.setItem(key, JSON.stringify(next));
  else localStorage.removeItem(key);
  useStore.setState({ [key]: next });
}

/** What the person decided in a project, and how to change it. */
export function useDecided(projectId: string) {
  const key = `oa-settle-${useMe().id}-${projectId}`;
  const stored = useStore((s) => s[key]);
  const kept = useMemo(() => stored ?? read(key), [stored, key]);
  return useMemo(() => {
    const put = (doubt: string, task: DoubtTask, more: Pick<Kept, "value" | "isOpen">) =>
      change(key, (all) => ({
        ...all,
        [task.task_id]: { doubt, question: task.question_id, target: task.target, ...more },
      }));
    return {
      kept,
      keep: (doubt: string, task: DoubtTask, value: unknown) => put(doubt, task, { value }),
      leaveOpen: (doubt: string, task: DoubtTask) => put(doubt, task, { isOpen: true }),
      forget: (taskIds: string[]) =>
        taskIds.length &&
        change(key, (all) =>
          Object.fromEntries(Object.entries(all).filter(([id]) => !taskIds.includes(id))),
        ),
      restore: (some: AllKept) => change(key, (all) => ({ ...some, ...all })),
    };
  }, [kept, key]);
}

/** The tasks of a group that somebody decided and has not settled, or took back. */
export const idsIn = (kept: AllKept, doubt: string): string[] =>
  Object.keys(kept).filter((id) => kept[id]!.doubt === doubt);

/** What is decided about each task: by the person, or else what is proposed for it. */
export function decisionsOn(tasks: DoubtTask[], kept: AllKept): Map<string, unknown> {
  const found = new Map<string, unknown>();
  for (const task of tasks) {
    const mine = kept[task.task_id];
    if (mine && mine.question === task.question_id && mine.target === task.target) {
      if (!mine.isOpen) found.set(task.task_id, mine.value);
    } else if (task.proposed !== null) found.set(task.task_id, task.proposed);
  }
  return found;
}
