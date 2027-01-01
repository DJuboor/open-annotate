/** The groups of tasks that need a decision, and the tasks in one of them. */
import { useMemo } from "react";
import { create } from "zustand";
import { api, http, type Schemas } from "@/api/client";
import { type Bits, bitsOf, toBase64 } from "@/map/bits";
import { mapChanged, useFound } from "./data";
import type { MapState } from "./state";

export type Doubt = Schemas["Doubt"];
export type Doubts = Schemas["Doubts"];
export type DoubtTask = Schemas["DoubtTask"];
export type Side = Schemas["Side"];

/** How many of a group are decided in one go. The rest follows as another one. */
export const AT_ONCE = 200;

/** How many tasks of each group are decided here, and not all saved yet. */
const useUnsaved = create<Record<string, number>>()(() => ({}));

export const useSaving = (doubt: string): number => useUnsaved((s) => s[doubt] ?? 0);

/** The groups. What was just decided counts as done, while it is still being saved. */
export function useDoubts(projectId: string, enabled = true) {
  const query = api.useQuery(
    "get",
    "/projects/{project_id}/doubts",
    { params: { path: { project_id: projectId } } },
    { enabled, refetchInterval: (q) => (q.state.data?.refreshing ? 2000 : 60_000) },
  );
  const unsaved = useUnsaved();
  const data = useMemo(() => query.data && without(query.data, unsaved), [query.data, unsaved]);
  return { data, error: query.error, refetch: query.refetch };
}

function without(found: Doubts, unsaved: Record<string, number>): Doubts {
  const doubts = found.doubts.map((d) =>
    unsaved[d.id] ? { ...d, open: Math.max(0, d.open - unsaved[d.id]!) } : d,
  );
  const n = found.doubts.reduce((sum, d, i) => sum + d.open - doubts[i]!.open, 0);
  return { ...found, doubts, open: found.open - n, settled: found.settled + n };
}

/** The tasks of a group that nobody has decided yet, the clearest examples first. */
export const useDoubtTasks = (projectId: string, doubt: string | null | undefined) =>
  api.useQuery(
    "get",
    "/projects/{project_id}/doubts/tasks",
    {
      params: {
        path: { project_id: projectId },
        query: { doubt: doubt ?? "", open: true, limit: AT_ONCE },
      },
    },
    // Somebody may come back from the editor, where they decided one of them.
    { enabled: !!doubt, staleTime: 20_000, retry: false, refetchOnWindowFocus: "always" },
  );

/** Where the tasks of a group are on a map. */
export function usePointsOf(
  tasks: DoubtTask[] | undefined,
  count: number,
  isHere: boolean,
): Bits | null {
  return useMemo(() => {
    if (!tasks || !isHere) return null;
    return bitsOf(
      count,
      tasks.flatMap((t) => t.item.n ?? []),
    );
  }, [tasks, count, isHere]);
}

/** Where they are on a map that is not the one on which the group was found. */
export function useElsewhere(
  { scope, made }: Pick<MapState, "scope" | "made">,
  from: string | null | undefined,
  tasks: DoubtTask[] | undefined,
): Bits | null {
  const wanted = useMemo(() => {
    const points = tasks?.flatMap((t) => t.item.n ?? []) ?? [];
    if (!from || !points.length) return null;
    const bits = bitsOf(Math.max(...points) + 1, points);
    return { filter: { points: { map_id: from, bits: toBase64(bits) } } };
  }, [from, tasks]);
  return useFound(scope, made.id, wanted).data?.bits ?? null;
}

export interface Decision {
  task: DoubtTask;
  /** undefined says that what the task has now is right. */
  value: unknown;
}

const PART = 20; // tasks in one request

export type Failed = { task: DoubtTask; why: string };

/**
 * Saves decisions about a group, while people go on with the next one. Returns those that did not
 * work, with the reason.
 */
export async function save(
  doubt: Doubt,
  decisions: Decision[],
  part: (some: Decision[]) => Promise<Failed[]>,
): Promise<Failed[]> {
  const count = (by: number) =>
    useUnsaved.setState((before) => ({ [doubt.id]: (before[doubt.id] ?? 0) + by }));
  const warn = (event: BeforeUnloadEvent) => event.preventDefault();
  count(decisions.length);
  window.addEventListener("beforeunload", warn);
  try {
    const failed: Failed[] = [];
    for (let from = 0; from < decisions.length; from += PART) {
      failed.push(...(await part(decisions.slice(from, from + PART))));
    }
    return failed;
  } finally {
    window.removeEventListener("beforeunload", warn);
    await mapChanged();
    count(-decisions.length);
  }
}

export async function settle(
  projectId: string,
  some: Decision[],
  activeMs: number,
): Promise<Failed[]> {
  const { data } = await http.POST("/projects/{project_id}/settle", {
    params: { path: { project_id: projectId } },
    body: {
      active_ms: Math.round(activeMs),
      tasks: some.map(({ task, value }) => ({
        task_id: task.task_id,
        answers:
          value === undefined || !task.question_id
            ? []
            : [{ question_id: task.question_id, target: task.target, value }],
      })),
    },
  });
  return failedOf(data!, some);
}

/** Takes decisions back that were saved, so that the tasks are in their group again. */
export async function unsettle(projectId: string, some: Decision[]): Promise<Failed[]> {
  const { data } = await http.POST("/projects/{project_id}/settle/undo", {
    params: { path: { project_id: projectId } },
    body: { task_ids: some.map((d) => d.task.task_id) },
  });
  await mapChanged();
  return failedOf(data!, some);
}

const failedOf = (results: Schemas["AnswerResult"][], some: Decision[]): Failed[] =>
  results.flatMap((result) => {
    const why = result.error ?? result.problems?.[0]?.message;
    const task = some.find((d) => d.task.task_id === result.task_id)?.task;
    return why && task ? [{ task, why }] : [];
  });

/** Nobody has to label what does not belong. */
export async function skip(projectId: string, some: Decision[]): Promise<Failed[]> {
  await http.POST("/projects/{project_id}/tasks/edit", {
    params: { path: { project_id: projectId } },
    body: {
      action: "skip",
      task_ids: some.map((d) => d.task.task_id),
      reason: "Does not belong in this data",
    },
  });
  return [];
}

/** Opens tasks again that were skipped, so that they wait for somebody to label them. */
export async function unskip(projectId: string, some: Decision[]): Promise<void> {
  await http.POST("/projects/{project_id}/tasks/edit", {
    params: { path: { project_id: projectId } },
    body: { action: "reopen", task_ids: some.map((d) => d.task.task_id) },
  });
  await mapChanged();
}
