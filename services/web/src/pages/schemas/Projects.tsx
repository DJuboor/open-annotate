/** The projects that use a label schema, and moving them to its latest version. */
import { ArrowRight } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router";
import { ApiError, api, type Schemas } from "@/api/client";
import { count, plural } from "@/lib/format";
import { JobProgress, useJob } from "@/shell/Jobs";
import { useOrg } from "@/shell/me";
import { Button, CopyButton, Cover, type Modality, Notice, toast, toastError } from "@/ui";
import { Move, MoveAll, moveAllTo, moveTo, versionsChanged } from "../projects/settings/Move";
import { FinishedBefore, Misfits } from "../projects/tasks/Misfits";
import { useRoles } from "../settings/rights";
import { rememberedModality } from "./create";

type Project = Schemas["ProjectOut"];

/** Those in use, then the archived ones, which keep their label schema. */
function useProjects(): Project[] | undefined {
  const path = { org_id: useOrg().id };
  const inUse = api.useQuery("get", "/orgs/{org_id}/projects", { params: { path } }).data;
  const archived = api.useQuery("get", "/orgs/{org_id}/projects", {
    params: { path, query: { archived: true } },
  }).data;
  return inUse && archived && [...inUse, ...archived];
}

/** Those that somebody can see, and how many of all the others there are. */
export function useProjectsWith(schema: { id: string; project_count: number }): {
  projects: Project[];
  hidden: number;
} {
  const all = useProjects();
  const projects = all?.filter((p) => p.ontology.ontology_id === schema.id) ?? [];
  return { projects, hidden: all ? schema.project_count - projects.length : 0 };
}

/** Who uses each label schema, and which data it is for: what somebody chose, or that of a project. */
export function useUses(): (ontologyId: string) => {
  projects: Project[];
  modality?: Modality;
  /** One of the things that are labeled with it. */
  photo?: string | null;
} {
  const all = useProjects();
  return (id) => {
    const projects = all?.filter((p) => p.ontology.ontology_id === id) ?? [];
    return {
      projects,
      modality: rememberedModality(id) ?? projects[0]?.modality,
      photo: projects[0]?.covers[0]?.thumb_url,
    };
  };
}

export function ProjectRows({
  projects,
  hidden,
  latest,
}: {
  projects: Project[];
  hidden: number;
  latest: { id: string; version: number };
}) {
  const { roles } = useRoles();
  const manages = (p: Project) =>
    !!roles.find((r) => r.key === p.role)?.permissions.includes("project.manage");
  const behind = projects.filter(
    (p) => p.ontology.version < latest.version && !p.archived_at && manages(p),
  );
  return (
    <>
      <Together behind={behind} projects={projects} latest={latest} />
      {projects.length > 0 && (
        <ul className="divide-y">
          {projects.map((p) => (
            <Row key={p.id} project={p} latest={latest} manages={manages(p)} />
          ))}
        </ul>
      )}
      {hidden > 0 && (
        <p className="mt-2 text-ink-3 text-small">
          {projects.length ? "And " : ""}
          {hidden} {projects.length ? "more " : ""}
          {hidden === 1 ? "project" : "projects"} you cannot see
        </p>
      )}
    </>
  );
}

/** Refused because some labels do not fit, which is for somebody to decide about. */
const isAsking = (error: unknown) =>
  error instanceof ApiError && error.code === "labels_do_not_fit";

/** One button for all projects at an earlier version, and which of them could not move. */
function Together({
  behind,
  projects,
  latest,
}: {
  behind: Project[];
  projects: Project[];
  latest: { id: string; version: number };
}) {
  const [starting, setStarting] = useState(false);
  const [deciding, setDeciding] = useState(false);
  const [jobId, setJobId] = useState<string>();
  const job = useJob(jobId, (ended) => {
    versionsChanged();
    const moved = Number(ended.result?.moved ?? 0);
    if (moved)
      toast(
        `${plural(moved, "project")} ${moved === 1 ? "labels" : "label"} with version ${latest.version} now`,
      );
  });
  const ontologyId = projects[0]?.ontology.ontology_id ?? "";
  const start = async () => {
    setStarting(true);
    try {
      setJobId((await moveAllTo(ontologyId, latest)).id);
    } catch (error) {
      if (isAsking(error)) setDeciding(true);
      else toastError(error);
    } finally {
      setStarting(false);
    }
  };
  const failed = (job?.result?.failed ?? []) as { id: string; why: string }[];
  return (
    <>
      {job && job.state !== "succeeded" ? (
        <JobProgress job={job} className="my-3" />
      ) : (
        behind.length > 1 && (
          <Button size="sm" className="my-2" icon={ArrowRight} loading={starting} onClick={start}>
            Move all {count(behind.length)} to version {latest.version}
          </Button>
        )
      )}
      {failed.length > 0 && (
        <Notice
          tone="warn"
          className="my-3"
          title={`${plural(failed.length, "project")} could not be moved`}
        >
          <ul className="space-y-1">
            {failed.map((f) => (
              <li key={f.id}>
                <span className="font-[560]">
                  {projects.find((p) => p.id === f.id)?.name ?? "A project"}
                </span>
                : {f.why}
              </li>
            ))}
          </ul>
        </Notice>
      )}
      {deciding && (
        <MoveAll
          ontologyId={ontologyId}
          count={behind.length}
          to={latest}
          onStart={(started) => setJobId(started.id)}
          onClose={() => setDeciding(false)}
        />
      )}
    </>
  );
}

function Row({
  project,
  latest,
  manages,
}: {
  project: Project;
  latest: { id: string; version: number };
  manages: boolean;
}) {
  const behind = project.ontology.version < latest.version;
  const [moving, setMoving] = useState(false);
  // Labels that do not fit are for somebody to decide about, which takes more than a button.
  const [deciding, setDeciding] = useState(false);
  const move = async () => {
    setMoving(true);
    try {
      await moveTo(project, latest);
    } catch (error) {
      if (isAsking(error)) setDeciding(true);
      else toastError(error);
    } finally {
      setMoving(false);
    }
  };
  return (
    <li className="flex min-h-11 items-center gap-x-3 gap-y-1 py-1.5 flex-wrap text-small">
      <Cover
        looks={project.covers}
        modality={project.modality}
        room={1}
        className="size-8 rounded-[8px]"
      />
      <Link
        to={`/projects/${project.id}`}
        className="min-w-0 max-w-[60%] truncate font-[560] hover:underline"
      >
        {project.name}
      </Link>
      <span className="num mr-auto shrink-0 text-ink-3">
        Version {project.ontology.version}
        {project.archived_at && ", archived"}
      </span>
      {behind &&
        (manages ? (
          <Button size="xs" icon={ArrowRight} loading={moving} onClick={move}>
            Move to version {latest.version}
          </Button>
        ) : (
          <CopyButton
            size="xs"
            label="Copy a link for its manager"
            text={`${location.origin}/schemas/${project.ontology.ontology_id}?view=versions`}
          />
        ))}
      {!behind && (
        <div className="flex basis-full flex-wrap gap-x-4 pl-11 empty:hidden">
          <Misfits projectId={project.id} />
          <FinishedBefore project={project} />
        </div>
      )}
      {deciding && <Move project={project} to={latest} onClose={() => setDeciding(false)} />}
    </li>
  );
}
