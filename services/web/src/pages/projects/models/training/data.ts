/** Models made from a project's own labels: read from the server. */
import { api, refresh } from "@/api/client";
import { REFRESH } from "../rest";
import type { Training } from "./words";

const PATH = "/projects/{project_id}/training";

/** Follows what was trained, sooner while a training goes on.
 * With keepTogether, what the next one would learn is divided that way, and not as the last time. */
export function useTraining(projectId: string, enabled: boolean, keepTogether?: string) {
  return api.useQuery(
    "get",
    PATH,
    { params: { path: { project_id: projectId }, query: { keep_together: keepTogether } } },
    {
      enabled,
      placeholderData: (before) => before,
      refetchInterval: (q) => (isBusy(q.state.data) ? 2000 : 15_000),
    },
  );
}

const isBusy = (t: Training | undefined) =>
  !!t && (!!t.now || (t.possible && !t.lesson) || !!t.models.find((m) => !m.score));

export const readAgain = () => refresh(PATH, ...REFRESH);
