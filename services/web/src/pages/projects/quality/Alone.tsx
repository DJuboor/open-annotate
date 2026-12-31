/** What says something about quality where nobody labeled the same task as somebody else. */
import type { ReactNode } from "react";
import { api, type Schemas } from "@/api/client";
import { percent, plural } from "@/lib/format";
import { useDoubts } from "@/pages/explore/doubts";
import { useCanInProject, useProject } from "@/shell/project";
import { ButtonLink, StateBar } from "@/ui";
import { tasksAt } from "../parts";
import { items } from "../workflow";
import { curveOf, scoresAt } from "./confidence";

export function Alone() {
  const project = useProject();
  const manage = useCanInProject("project.manage");
  const reviews = useCanInProject("task.review");
  const { progress, workflow, label_schema: schema } = project;
  const at = `/projects/${project.id}`;
  const several = (workflow.labels_per_item ?? 1) > 1;
  const { classes = [], questions = [] } = schema;
  const isWritten = !classes.length && questions.every((q) => q.type === "text");
  const gold = api.useQuery("get", "/projects/{project_id}/gold", {
    params: { path: { project_id: project.id } },
  });
  const origins = api.useQuery("get", "/projects/{project_id}/evaluations", {
    params: { path: { project_id: project.id } },
  });
  const model = origins.data?.toSorted((a, b) => b.task_count - a.task_count)[0];
  const doubts = useDoubts(project.id).data;
  // Items unlike all others are in there too, and many of them have no label.
  const wrong = (doubts?.doubts ?? [])
    .filter((d) => d.kind !== "unusual")
    .reduce((n, d) => n + d.open, 0);
  const scores = (gold.data ?? []).flatMap((g) => g.people.map((p) => p.score));
  const total = progress.total;
  return (
    <>
      <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
        <p className="min-w-0 flex-1 basis-72 text-pretty text-heading">
          <strong className="font-[620]">Nothing to compare{!isWritten && " yet"}.</strong>{" "}
          <span className="text-ink-2">
            {isWritten
              ? "People answer in their own words here, and two people never write the same."
              : several
                ? `Agreement appears when ${workflow.labels_per_item} people have labeled the same task.`
                : "Each task is labeled by one person."}
          </span>
        </p>
        {!isWritten && !several && manage && (
          <ButtonLink to={`${at}/settings`}>Have tasks labeled twice</ButtonLink>
        )}
      </div>
      <ul className="mt-9 grid gap-x-14 border-t sm:grid-cols-[repeat(auto-fit,minmax(15rem,1fr))]">
        {!!doubts?.computed_at && (
          <Sign
            title="Labels that look wrong"
            value={wrong ? items(wrong, project.modality) : "None"}
            action={
              wrong > 0 && (
                <ButtonLink
                  variant={reviews ? "need" : "secondary"}
                  to={tasksAt(project.id, { view: "map" })}
                >
                  {`${reviews ? "Check" : "Look at"} ${wrong === 1 ? "it" : "them"}`}
                </ButtonLink>
              )
            }
          >
            {wrong
              ? `${wrong === 1 ? "stands" : "stand"} out from what is similar, or people answered differently.`
              : "No label differs from those of similar items."}
          </Sign>
        )}
        <Sign
          title="Progress"
          value={percent(total ? progress.done / total : 0)}
          action={<ButtonLink to={`${at}/quality/progress`}>See each day</ButtonLink>}
        >
          of {plural(total, "task")} have final labels.
          <StateBar progress={progress} className="mt-3 max-w-xs" />
        </Sign>
        {gold.data && (
          <Sign
            title="Gold tasks"
            value={scores.length ? percent(mean(scores)) : gold.data.length ? "Not tried" : "None"}
            action={
              gold.data.length > 0 ? (
                <ButtonLink to={`${at}/quality/gold`}>Open gold tasks</ButtonLink>
              ) : (
                manage && <ButtonLink to={`${at}/quality/gold?add=1`}>Add gold tasks</ButtonLink>
              )
            }
          >
            {scores.length
              ? `right on tasks with a known answer, in ${plural(scores.length, "try", "tries")}.`
              : gold.data.length
                ? `${plural(gold.data.length, "task has", "tasks have")} a known answer. Nobody got one yet.`
                : "With a few known answers you see how often people are right, also when each works alone."}
          </Sign>
        )}
        {model && <Suggested origin={model} />}
      </ul>
    </>
  );
}

const mean = (all: number[]) => all.reduce((a, b) => a + b, 0) / all.length;

/** How often what a model or an import suggested is what people made final. */
function Suggested({ origin }: { origin: Schemas["Origin"] }) {
  const { id } = useProject();
  const { data } = api.useQuery("get", "/projects/{project_id}/evaluation", {
    params: {
      path: { project_id: id },
      query: { origin: origin.origin, iou: 0.5, min_confidence: 0 },
    },
  });
  if (!data?.computed_at || !data.task_count) return null;
  const curve = curveOf(data.classes) ?? curveOf(data.questions);
  const right = curve ? scoresAt(curve, 0).precision : data.accuracy;
  if (right == null) return null;
  return (
    <Sign
      title={origin.origin}
      value={percent(right)}
      action={<ButtonLink to={`/projects/${id}/quality/model`}>See where it is wrong</ButtonLink>}
    >
      of what it suggested is right, compared with {plural(data.task_count, "finished task")}.
    </Sign>
  );
}

function Sign({
  title,
  value,
  action,
  children,
}: {
  title: string;
  value: string;
  action: ReactNode;
  children: ReactNode;
}) {
  return (
    <li className="flex min-w-0 flex-col items-start border-b py-7">
      <h2 className="font-[600] text-body">{title}</h2>
      <p className="num mt-3 font-[620] text-[2.25rem] leading-none tracking-[-0.03em]">{value}</p>
      <div className="mt-2.5 mb-5 w-full max-w-[44ch] text-pretty text-body text-ink-2">
        {children}
      </div>
      {action && <div className="mt-auto">{action}</div>}
    </li>
  );
}
