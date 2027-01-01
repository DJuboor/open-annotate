/** A project at a glance: for whoever works in it what to do, for others where it stands. */
import { LayoutGrid, ListChecks, Plus, Shapes } from "lucide-react";
import { Link, useNavigate } from "react-router";
import { api } from "@/api/client";
import { whyNoGrid } from "@/editor/grid/fit";
import { useAddress } from "@/lib/address";
import { plural } from "@/lib/format";
import { dayHere } from "@/lib/period";
import { useCan } from "@/shell/me";
import { hasNothingToLabel, useCanInProject, useProject } from "@/shell/project";
import { Button, ButtonLink, DailyColumns, Empty, Notice, Page, toastError } from "@/ui";
import { AddData } from "./overview/AddData";
import { Attention } from "./overview/Attention";
import { Batches, useBatches } from "./overview/Batches";
import { Checking } from "./overview/Checking";
import { ForWorkers } from "./overview/ForWorkers";
import { Hero } from "./overview/Hero";
import { Labels } from "./overview/Labels";
import { Work } from "./overview/Work";

export default function Overview() {
  const { permissions } = useProject();
  const works = permissions.includes("task.annotate") || permissions.includes("task.review");
  return works && !permissions.includes("analytics.read") ? <ForWorkers /> : <ForReaders />;
}

const CHART_DAYS = 28;

function ForReaders() {
  const project = useProject();
  const readsNumbers = useCanInProject("analytics.read");
  const manages = useCanInProject("project.manage");
  const canAdd = useCan("data.read") && manages && !project.archived_at;
  const writes = useCan("data.write");
  const navigate = useNavigate();
  const labels = useCanInProject("task.annotate") && !project.archived_at;
  const { one, openPanel, closePanel } = useAddress();
  const at = `/projects/${project.id}`;
  const { data: stats } = api.useQuery(
    "get",
    "/projects/{project_id}/stats",
    {
      params: { path: { project_id: project.id }, query: { since: dayHere(CHART_DAYS - 1) } },
    },
    { refetchInterval: (q) => (q.state.data?.refreshing ? 1500 : 30_000) },
  );
  const { data: batches } = useBatches(project.id);
  const progress = stats?.progress ?? project.progress;
  const finished = stats?.days.reduce((n, d) => n + d.completed, 0) ?? 0;
  // One or two columns are no picture of how the work goes.
  const isMoving = (stats?.days.filter((d) => d.completed).length ?? 0) > 2;
  const nothingToSay = hasNothingToLabel(project);
  const canGrade =
    writes && progress.done > 0 && project.label_schema.questions?.some((q) => q.type === "rubric");
  const grade = api.useMutation("post", "/projects/{project_id}/rubrics/dataset", {
    onSuccess: (made) => navigate(`/projects/new?dataset=${made.id}`),
    onError: toastError,
  });
  const actions = (
    <>
      {labels && progress.todo > 0 && !whyNoGrid(project) && (
        <ButtonLink to={`${at}/grid`} icon={LayoutGrid}>
          Many at a time
        </ButtonLink>
      )}
      {canGrade && (
        <Button
          icon={ListChecks}
          loading={grade.isPending}
          onClick={() => grade.mutate({ params: { path: { project_id: project.id } } })}
        >
          Grade by these rubrics
        </Button>
      )}
      {canAdd && (
        <Button icon={Plus} onClick={() => openPanel({ add: "1" })}>
          Add data
        </Button>
      )}
    </>
  );
  return (
    <Page title={project.name} description={project.description}>
      {project.archived_at && (
        <Notice className="mb-6" title="This project is archived">
          It gives out no tasks. Bring it back in its{" "}
          <Link className="underline underline-offset-3" to={`${at}/settings`}>
            settings
          </Link>
          .
        </Notice>
      )}
      {manages && nothingToSay && (
        <Notice
          tone="warn"
          className="mb-6"
          title="People have nothing to say about the data yet"
          action={
            <ButtonLink
              size="sm"
              variant="primary"
              icon={Shapes}
              to={`/schemas/${project.ontology.ontology_id}`}
            >
              Design the label schema
            </ButtonLink>
          }
        >
          Add classes or questions, publish them, then choose that version in the settings of this
          project.
        </Notice>
      )}
      {batches?.length === 0 && !progress.total ? (
        <Empty
          icon={ListChecks}
          title="No data yet"
          action={
            canAdd && (
              <Button
                variant={nothingToSay ? "secondary" : "primary"}
                icon={Plus}
                onClick={() => openPanel({ add: "1" })}
              >
                Add data
              </Button>
            )
          }
        >
          Each item you add becomes a task that people can label.
        </Empty>
      ) : (
        <>
          <Hero progress={progress} forecast={stats?.forecast} actions={actions} />
          <Labels stats={stats} />
          <div className="mt-12 grid items-start gap-5 empty:hidden lg:grid-cols-2 lg:*:only:col-span-2">
            {stats && isMoving ? (
              <>
                <div className="peer min-w-0 space-y-5 empty:hidden">
                  <Checking />
                  {readsNumbers && <Attention />}
                </div>
                <section className="min-w-0 rounded-lg bg-surface p-5 shadow-card lg:peer-empty:col-span-2">
                  <DailyColumns
                    title="Finished each day"
                    note={`${plural(finished, "task")} in four weeks`}
                    days={stats.days.map((d) => d.day)}
                    series={[{ name: "Done", values: stats.days.map((d) => d.completed) }]}
                  />
                </section>
              </>
            ) : (
              <>
                <Checking />
                {readsNumbers && <Attention />}
              </>
            )}
          </div>
          <Batches />
          {!!stats?.people.length && <Work />}
        </>
      )}
      {canAdd && one("add") && (
        <AddData from={one("add")!} onClose={() => closePanel({ add: null })} />
      )}
    </Page>
  );
}
