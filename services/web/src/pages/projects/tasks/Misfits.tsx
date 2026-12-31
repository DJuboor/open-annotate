/** Leads to the tasks that need a second look since the label schema changed. */
import { ChevronRight, TriangleAlert } from "lucide-react";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { api, type Schemas } from "@/api/client";
import { count, listed, plural } from "@/lib/format";
import { tasksAt } from "../parts";
import { things } from "../workflow";
import { useTaskCounts } from "./data";

/** Those with labels that the label schema has no place for any more. */
export function Misfits({ projectId }: { projectId: string }) {
  const { data } = useTaskCounts(projectId, { filter: { misfits: true } });
  if (!data?.total) return null;
  return (
    <Leads to={tasksAt(projectId, { misfits: "1" })}>
      <TriangleAlert className="size-3.5 shrink-0 text-warn" aria-hidden />
      {plural(data.total, "task")} {data.total === 1 ? "has" : "have"} labels that no longer fit
    </Leads>
  );
}

const NAMED = 3;

/** Those that people finished before the newest classes and questions existed. */
export function FinishedBefore({
  project,
}: {
  project: Pick<Schemas["ProjectOut"], "id" | "modality">;
}) {
  const { data } = api.useQuery("get", "/projects/{project_id}/ontology", {
    params: { path: { project_id: project.id } },
  });
  if (!data?.finished_before) return null;
  const { added, finished_before: n } = data;
  const names = added.slice(0, NAMED).map((name) => `“${name}”`);
  if (added.length > NAMED) names.push(`${count(added.length - NAMED)} more`);
  return (
    <Leads to={tasksAt(project.id, { before: "1" })}>
      {count(n)} finished {things(n, project.modality)} {n === 1 ? "was" : "were"} labeled before{" "}
      {listed(names)} existed
    </Leads>
  );
}

const Leads = ({ to, children }: { to: string; children: ReactNode }) => (
  <Link
    to={to}
    className="num inline-flex min-h-8 items-center gap-1.5 rounded-xs text-ink-2 text-small hover:text-ink hover:underline pointer-coarse:min-h-11"
  >
    {children}
    <ChevronRight className="size-3.5 shrink-0 text-ink-3" aria-hidden />
  </Link>
);
