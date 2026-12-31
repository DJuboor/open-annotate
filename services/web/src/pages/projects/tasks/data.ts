/** Reading the tasks of a project page by page, and what to read again when they change. */
import { useInfiniteQuery } from "@tanstack/react-query";
import { api, http, refresh, type Schemas } from "@/api/client";
import type { TaskFilter } from "./filters";

export type TaskRow = Schemas["TaskRow"];
export type TaskOrder = NonNullable<Schemas["TaskQuery"]["order"]>;
export type TaskCounts = Schemas["TaskCounts"];
export type TasksChosen = Schemas["TasksChosen"];

const PATH = "/projects/{project_id}/tasks/query";
const PAGE = 100;

/** The tasks that match. More of them load as somebody scrolls. */
export function useTasks(
  projectId: string,
  filter: TaskFilter,
  order: TaskOrder = "newest",
  enabled = true,
) {
  return useInfiniteQuery({
    enabled,
    queryKey: ["post", PATH, projectId, filter, order],
    queryFn: async ({ pageParam, signal }) => {
      const { data } = await http.POST(PATH, {
        params: { path: { project_id: projectId } },
        body: { filter, order, after: pageParam, limit: PAGE },
        signal,
      });
      return data!;
    },
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.next,
    placeholderData: (before) => before,
  });
}

/** How many tasks there are and what could be done with them, before anybody does it. */
export function useTaskCounts(projectId: string, chosen: TasksChosen, enabled = true) {
  return api.useQuery(
    "post",
    "/projects/{project_id}/tasks/count",
    { params: { path: { project_id: projectId } }, body: chosen },
    { enabled, placeholderData: (before) => before },
  );
}

/** Reads again whatever shows tasks, after some of them changed. */
export const tasksChanged = () =>
  refresh(
    PATH,
    "/projects/{project_id}/tasks/cards",
    "/projects/{project_id}/tasks/count",
    "/projects/{project_id}/batches",
    "/projects/{project_id}/stats",
    "/projects/{project_id}/attention",
    "/projects/{project_id}/members",
    "/projects/{project_id}",
    "/orgs/{org_id}/projects",
    "/orgs/{org_id}/jobs",
    "/tasks/{task_id}",
    "/tasks/{task_id}/labels",
    "/tasks/{task_id}/history",
    "/me/work",
  );
