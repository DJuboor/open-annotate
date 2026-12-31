/** Saving a change to a project, for every tab of its settings. */
import { api, queries, refresh } from "@/api/client";

export function useSaveProject() {
  return api.useMutation("patch", "/projects/{project_id}", {
    onSuccess: (project) => {
      queries.setQueriesData(
        {
          predicate: ({ queryKey }) =>
            queryKey[0] === "get" &&
            queryKey[1] === "/projects/{project_id}" &&
            JSON.stringify(queryKey[2]).includes(project.id),
        },
        project,
      );
      // A job may change open tasks after this. When the list does not have it, it is over, and
      // the project has the new numbers. Otherwise ReadAgain waits for its end.
      void refresh("/orgs/{org_id}/projects", "/orgs/{org_id}/jobs", "/me/work").then(() =>
        refresh("/projects/{project_id}", "/projects/{project_id}/tasks/count"),
      );
    },
  });
}
