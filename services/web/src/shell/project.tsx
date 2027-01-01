/** The project that the address names, for all pages below /projects/:projectId. */
import { PencilLine } from "lucide-react";
import { createContext, type ReactNode, use, useEffect } from "react";
import { Outlet, useParams } from "react-router";
import { api, type Permission, queries, type Schemas } from "@/api/client";
import { isEmpty } from "@/pages/projects/new/draft";
import { checkable } from "@/pages/projects/objects/checkable";
import { ButtonLink, Cover, LoadError, NamedAbove, Skeleton, Waiting } from "@/ui";
import { WithBar } from "./bar";
import { switchOrg } from "./me";

export type Project = Schemas["ProjectDetail"];

const ProjectContext = createContext<Project | null>(null);

export function useProjectQuery(projectId: string | undefined) {
  return api.useQuery(
    "get",
    "/projects/{project_id}",
    { params: { path: { project_id: projectId ?? "" } } },
    { enabled: !!projectId },
  );
}

export function ProjectLayout() {
  const { projectId } = useParams();
  const { data: project, error, refetch } = useProjectQuery(projectId);
  const orgId = project?.org_id;
  useEffect(() => {
    if (orgId) switchOrg(orgId);
  }, [orgId]);
  if (error && !project) return <LoadError error={error} retry={refetch} className="pt-32" />;
  const listed = project ?? inList(projectId);
  const page = project ? (
    <ProjectContext value={project}>
      <NamedAbove value={true}>
        <Outlet />
      </NamedAbove>
    </ProjectContext>
  ) : (
    <Waiting>
      <div className="space-y-6 px-4 pt-6 sm:px-10">
        <Skeleton className="h-64 w-full rounded-lg" />
        <Skeleton className="h-6 w-1/3" />
        <Skeleton className="h-40 w-full rounded-lg" />
      </div>
    </Waiting>
  );
  return listed ? <Bar project={listed}>{page}</Bar> : page;
}

/** What a list that is loaded already says about a project, so its name is there at once. */
function inList(projectId: string | undefined): Schemas["ProjectOut"] | undefined {
  const lists = queries.getQueriesData<Schemas["ProjectOut"][]>({
    predicate: ({ queryKey }) => queryKey[1] === "/orgs/{org_id}/projects",
  });
  return lists.flatMap(([, projects]) => projects ?? []).find((p) => p.id === projectId);
}

/** The name of the project, its pages, and the way into the work. It stays while they change. */
function Bar({
  project,
  children,
}: {
  project: Schemas["ProjectOut"] & Partial<Project>;
  children: ReactNode;
}) {
  const can = (p: Permission) => !!project.permissions?.includes(p);
  const at = `/projects/${project.id}`;
  return (
    <WithBar
      back={{ to: "/projects", label: "All projects" }}
      to={at}
      name={project.name}
      cover={
        <Cover
          looks={project.covers}
          modality={project.modality}
          room={1}
          className="size-9 rounded-sm [view-transition-name:project-cover]"
        />
      }
      tabs={[
        { to: at, label: "Overview", end: true },
        can("project.read") && { to: `${at}/tasks`, label: "Explore" },
        can("analytics.read") && { to: `${at}/quality`, label: "Quality" },
        // Where people talk with models, there is nothing that a model could label before.
        can("project.manage") && !project.workflow?.talk && { to: `${at}/models`, label: "Models" },
        can("task.review") &&
          !!project.has_suggestions &&
          checkable(project).length > 0 && { to: `${at}/objects`, label: "Check objects" },
        can("labels.export") && { to: `${at}/export`, label: "Export" },
        can("project.manage") && { to: `${at}/settings`, label: "Settings" },
      ]}
      action={
        // Who only labels has one page, which has a larger button when something waits.
        can("task.annotate") &&
        can("project.read") &&
        !project.archived_at &&
        !hasNothingToLabel(project) && (
          <ButtonLink to={`${at}/label`} variant="primary" icon={PencilLine}>
            {project.workflow?.talk ? "Talk" : "Label"}
          </ButtonLink>
        )
      }
    >
      {children}
    </WithBar>
  );
}

/** Whether there is nothing to say in its tasks. A conversation with models is enough for that. */
export const hasNothingToLabel = ({ label_schema, workflow }: Partial<Project>): boolean =>
  !!label_schema && isEmpty(label_schema) && !workflow?.talk;

export function useProject(): Project {
  const project = use(ProjectContext);
  if (!project) throw new Error("useProject works only on pages of a project");
  return project;
}

/** Whether the person may do something in this project, where they can have another role. */
export function useCanInProject(permission: Permission): boolean {
  return useProject().permissions.includes(permission);
}
