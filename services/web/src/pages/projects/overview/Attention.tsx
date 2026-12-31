/** What else needs whoever runs a project: each line leads to the tasks it is about. */
import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { api } from "@/api/client";
import { ago, count, plural } from "@/lib/format";
import { useUploads } from "@/pages/datasets/uploads";
import { useCanInProject, useProject } from "@/shell/project";
import { LoadError, Skeleton, Waiting } from "@/ui";
import { couldFinish, isWorthIt, useLearned } from "../models/learning";
import { tasksAt } from "../parts";
import { items } from "../workflow";

export function Attention() {
  const project = useProject();
  const manages = useCanInProject("project.manage");
  const { data, error, refetch } = api.useQuery("get", "/projects/{project_id}/attention", {
    params: { path: { project_id: project.id } },
  });
  const learned = useLearned(project.id, manages && !project.archived_at).data;
  // What is being uploaded joins the project by itself, see alsoAddTo.
  const uploads = useUploads((s) => s.uploads);
  const isComing = (datasetId: string) =>
    uploads.some((u) => u.datasetId === datasetId && u.state !== "finished");
  if (error && !data) return <LoadError error={error} retry={refetch} className="py-6" />;
  if (!data)
    return (
      <Waiting>
        <div className="space-y-4 py-2">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="w-full" />
          ))}
        </div>
      </Waiting>
    );
  const at = (filters: Parameters<typeof tasksAt>[1]) => tasksAt(project.id, filters);
  const { ontology } = project;
  const waiting = data.latest.filter((c) => !c.answered);
  const found = [
    learned?.rest && isWorthIt(learned) && (
      <Item
        key="learned"
        to={`/projects/${project.id}/models`}
        detail={`People agreed with ${count(learned.rest.agreed)} of ${count(learned.rest.compared)} it was as sure of.`}
      >
        This project learned from your {plural(learned.learned_from, "answer")}. It could finish
        about {count(couldFinish(learned))} of the {count(learned.rest.open)} that are left.
      </Item>
    ),
    ...data.arrived
      .filter((a) => manages && !project.archived_at && !isComing(a.dataset_id))
      .map((a) => (
        <Item key={a.dataset_id} to={`/projects/${project.id}?add=${a.dataset_id}`}>
          {items(a.count, project.modality)} came into “{a.name}” later and{" "}
          {a.count === 1 ? "is" : "are"} not in this project. Add {a.count === 1 ? "it" : "them"}.
        </Item>
      )),
    manages && ontology.latest_version > ontology.version && (
      <Item key="schema" to={`/projects/${project.id}/settings/schema`}>
        Version {ontology.latest_version} of the label schema is published. People still label with
        version {ontology.version}.
      </Item>
    ),
    manages && !project.instructions && (
      <Item key="instructions" to={`/projects/${project.id}/settings`}>
        There are no instructions yet.
      </Item>
    ),
    ...data.held_up.slice(0, 3).map((h) => (
      <Item
        key={h.user.id}
        to={at({ assignee: h.user.id, open: "1" })}
        detail={h.returned > 0 && `${count(h.returned)} of them came back from a reviewer.`}
      >
        {h.user.name} holds {plural(h.tasks, "task")}, one untouched since {ago(h.waiting_since)}.
      </Item>
    )),
    data.held_up.length > 3 && (
      <Item key="held" to={at({ open: "1" })}>
        {plural(data.held_up.length - 3, "other person", "other people")} hold tasks they have not
        touched for days.
      </Item>
    ),
    data.unanswered > 0 && (
      <Item
        key="comments"
        to={
          data.unanswered === 1 && waiting[0]
            ? at({ task: waiting[0].task_id })
            : at({ comments: "unanswered" })
        }
        detail={
          waiting[0] && (
            <>
              {waiting[0].author?.name ?? "Somebody"}: “{waiting[0].body}”
            </>
          )
        }
      >
        {plural(data.unanswered, "comment")} without an answer.
      </Item>
    ),
    data.returned_often > 0 && (
      <Item
        key="returned"
        to={at({ returns: String(data.min_returns), state: ["todo", "review"] })}
      >
        {plural(data.returned_often, "task")} went back and forth{" "}
        {data.min_returns === 2 ? "twice" : `${count(data.min_returns)} times`} or more.
      </Item>
    ),
    data.skipped > 0 && (
      <Item
        key="skipped"
        to={at({ state: "skipped" })}
        detail={data.skip_reasons
          .slice(0, 3)
          .map((r) => `“${r.reason}”${r.count > 1 ? ` ${count(r.count)}×` : ""}`)
          .join(", ")}
      >
        {plural(data.skipped, "task")} skipped.
      </Item>
    ),
    data.conversations > data.unanswered && (
      <Item key="open" to={at({ comments: "open" })}>
        {plural(data.conversations - data.unanswered, "conversation")} with answers{" "}
        {data.conversations - data.unanswered === 1 ? "is" : "are"} not resolved.
      </Item>
    ),
  ].filter(Boolean);
  return found.length ? (
    <ul className="divide-y divide-line overflow-hidden rounded-lg bg-surface shadow-card">
      {found}
    </ul>
  ) : null;
}

function Item({ to, detail, children }: { to: string; detail?: ReactNode; children: ReactNode }) {
  return (
    <li>
      <Link
        to={to}
        className="group flex items-center gap-3 px-5 py-3 transition-colors hover:bg-hover"
      >
        <span className="min-w-0 flex-1">
          <span className="num block text-body">{children}</span>
          {detail && <span className="line-clamp-2 text-ink-3 text-small">{detail}</span>}
        </span>
        <ChevronRight className="size-4 shrink-0 text-ink-4 group-hover:text-ink" aria-hidden />
      </Link>
    </li>
  );
}
