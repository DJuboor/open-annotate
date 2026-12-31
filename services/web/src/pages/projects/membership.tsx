/** Adding people to projects and taking them out, from a project or from a person. */
import { http, refresh } from "@/api/client";
import { plural } from "@/lib/format";
import { confirm, toast, toastError } from "@/ui";
import { whoGoesOn } from "./GoOn";

export const membershipChanged = () =>
  refresh(
    "/projects/{project_id}/members",
    "/projects/{project_id}",
    "/projects/{project_id}/tasks/query",
    "/projects/{project_id}/tasks/count",
    "/projects/{project_id}/attention",
    "/orgs/{org_id}/projects",
    "/orgs/{org_id}/members",
    "/orgs/{org_id}/members/{user_id}",
    "/me/work",
  );

/** Adds people with a role, or with the one they have everywhere. Returns whether that worked. */
export async function addToProject(
  projectId: string,
  userIds: string[],
  role: string | null = null,
): Promise<boolean> {
  const params = { path: { project_id: projectId } };
  const body = { user_ids: userIds, role };
  const added = await http.POST("/projects/{project_id}/members", { params, body }).then(
    () => true,
    (error) => {
      toastError(error);
      return false;
    },
  );
  await membershipChanged();
  return added;
}

/** Takes somebody out of a project at once. Asks only when they have work open there. */
export async function takeOut(
  project: { id: string; name: string },
  user: { id: string; name: string },
  { role, open_tasks: open }: { role: string | null; open_tasks: number },
): Promise<void> {
  const path = { project_id: project.id, user_id: user.id };
  let next: ReturnType<typeof whoGoesOn> | undefined;
  if (open) {
    const { data } = await http
      .GET("/projects/{project_id}/members/{user_id}/open-work", { params: { path } })
      .catch(() => ({ data: undefined }));
    if (data?.people.length) next = whoGoesOn(data, { [project.id]: project.name });
    const goes =
      open === 1
        ? "The task they have open goes back to everybody. "
        : `The ${plural(open, "task")} they have open go back to everybody. `;
    const yes = await confirm({
      title: `Remove ${user.name} from ${project.name}?`,
      body: `${next ? "" : goes}What they labeled stays. They no longer see the project.`,
      field: next?.field,
      action: "Remove",
      danger: true,
    });
    if (!yes) return;
  }
  const query = { give_to: next?.chosen()?.id };
  try {
    await http.DELETE("/projects/{project_id}/members/{user_id}", { params: { path, query } });
    toast(`${user.name} is no longer in ${project.name}${next?.told() ?? ""}`, {
      label: "Undo",
      run: () => void addToProject(project.id, [user.id], role),
    });
  } catch (error) {
    toastError(error);
  }
  await membershipChanged();
}
