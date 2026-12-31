/** What models have not answered yet, letting one go on with it, and what is read again then. */
import { api, refresh } from "@/api/client";
import { useAddress } from "@/lib/address";
import { useProject } from "@/shell/project";
import { toastError } from "@/ui";
import { leastSure } from "./words";

export const REFRESH = [
  "/projects/{project_id}/models",
  "/projects/{project_id}/models/items",
  "/projects/{project_id}/first-pass",
  "/projects/{project_id}",
  "/orgs/{org_id}/jobs",
] as const;

/** How many items a model could label or be tried on. Pages do not wait for it: it may take long. */
export const useItemsForModels = (projectId: string) =>
  api.useQuery("get", "/projects/{project_id}/models/items", {
    params: { path: { project_id: projectId } },
  }).data;

/** Goes on with the last run of a model, so that nothing is asked or paid twice. */
export function useRest(modelId: string | undefined) {
  const project = useProject();
  const run = api.useMutation("post", "/projects/{project_id}/suggestions", {
    onSuccess: () => refresh(...REFRESH),
    onError: toastError,
  });
  return {
    isPending: run.isPending,
    start: () =>
      modelId &&
      run.mutate({
        params: { path: { project_id: project.id } },
        body: {
          model_connection_id: modelId,
          resume: true,
          prioritize: true,
          finished: false,
          compare: false,
          min_confidence: leastSure(project),
        },
      }),
  };
}

export const KEPT = [2, 5, 10, 20];

/** How many of 100 items people go on to check. As many as so far, unless the address says otherwise. */
export function useKept(): number {
  const now = useProject().workflow.blind_percent ?? 0;
  const wanted = Number(useAddress().one("keep"));
  return [wanted, now].find((share) => KEPT.includes(share)) ?? 5;
}
