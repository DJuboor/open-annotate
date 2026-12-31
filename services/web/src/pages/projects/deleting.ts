/** Deleting projects. The samples of OpenAnnotate go without typing their names, all at once. */
import { useMutation } from "@tanstack/react-query";
import { http, refresh, type Schemas } from "@/api/client";
import { plural } from "@/lib/format";
import { toastError } from "@/ui";

type Project = Pick<Schemas["ProjectOut"], "id" | "name">;

export const useDeleteProjects = () =>
  useMutation({
    mutationFn: ({ projects, along = false }: { projects: Project[]; along?: boolean }) =>
      Promise.all(
        projects.map(({ id, name }) =>
          http.DELETE("/projects/{project_id}", {
            params: { path: { project_id: id }, query: { confirm: name, with_datasets: along } },
          }),
        ),
      ),
    onSettled: () =>
      refresh(
        "/orgs/{org_id}/projects",
        "/orgs/{org_id}/datasets",
        "/orgs/{org_id}/ontologies",
        "/orgs/{org_id}/jobs",
        "/me/work",
      ),
    onError: toastError,
  });

/** What goes with samples. What somebody uses in a project of their own stays. */
export const aboutSamples = (samples: Project[]) => {
  const isOne = samples.length === 1;
  return {
    title: isOne
      ? `Delete ${samples[0]!.name}?`
      : `Delete ${plural(samples.length, "sample project")}?`,
    body: `${isOne ? "Its" : "Their"} data, label ${isOne ? "schema" : "schemas"}, exports and everything people labeled in ${isOne ? "it" : "them"} go too. Data and label schemas that another project uses stay.`,
    action: isOne ? "Delete sample" : `Delete ${plural(samples.length, "sample")}`,
    danger: true,
  };
};
