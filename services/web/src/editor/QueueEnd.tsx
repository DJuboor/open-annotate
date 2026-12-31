/** When nothing is left in a queue: what somebody did today, and what else is ready for them. */
import { ArrowLeft } from "lucide-react";
import type { ReactNode } from "react";
import { Link, useNavigate } from "react-router";
import { api } from "@/api/client";
import { plural } from "@/lib/format";
import { MyTasks, useOpen } from "@/pages/home/MyTasks";
import { byUrgency } from "@/pages/home/order";
import { toLabel, toReview, type Work, WorkButtons, WorkNote } from "@/pages/home/Ready";
import { BigCard, CARDS } from "@/pages/home/Rows";
import { useProjectQuery } from "@/shell/project";
import { ButtonLink, Heading, IconButton, Section } from "@/ui";
import { JustDone } from "./JustDone";
import type { Stage } from "./types";

export function QueueEnd({ projectId, stage }: { projectId: string; stage: Stage }) {
  const go = useNavigate();
  const { data: project } = useProjectQuery(projectId);
  const mine = { params: { query: { org_id: project?.org_id ?? "" } } };
  const now = { enabled: !!project, staleTime: 0, refetchInterval: 15_000 };
  const { data: work } = api.useQuery("get", "/me/work", mine, now);
  const { data } = api.useQuery("get", "/me/tasks", mine, now);
  const held = useOpen(data ?? []);
  const here = work?.find((w) => w.project_id === projectId);
  const doneHere = here?.submitted_today ?? 0;
  const doneToday = work?.reduce((sum, w) => sum + w.submitted_today, 0) ?? 0;
  // What is left in this project comes first: somebody is in it already.
  const ready = (work ?? [])
    .filter((w) => toLabel(w) + toReview(w) > 0)
    .sort(
      (a, b) =>
        Number(b === here) - Number(a === here) ||
        byUrgency(a, b) ||
        toLabel(b) + toReview(b) - toLabel(a) - toReview(a),
    );
  const canExport = project?.permissions.includes("labels.export");
  const isDone = !!work && !ready.length && !held.length;

  return (
    <main className="h-dvh overflow-y-auto bg-canvas pt-[env(safe-area-inset-top)]">
      <div className="flex h-14 items-center gap-2 px-2.5">
        <IconButton icon={ArrowLeft} label="To your work" onClick={() => go("/")} />
        <div className="min-w-0">
          <Link
            to={`/projects/${projectId}`}
            className="block truncate font-[600] text-body leading-5 hover:underline"
          >
            {project?.name}
          </Link>
          <JustDone />
        </div>
      </div>
      <div className="mx-auto w-full max-w-[72rem] px-4 pt-[8vh] pb-24 sm:px-10">
        <header className="animate-rise">
          <Heading className="font-[640] text-display max-sm:text-title">
            {stage === "review" ? "Nothing is waiting for review" : "Nothing is left to label"}
          </Heading>
          <p className="mt-3 max-w-[60ch] text-pretty text-ink-2 text-reading">
            <Today
              here={doneHere}
              all={doneToday}
              project={project?.name}
              to={`/projects/${projectId}/finished`}
            />{" "}
            {isDone &&
              `New tasks appear here when data is added${stage === "annotate" ? " or a reviewer sends work back" : ""}.`}
          </p>
          {(isDone || canExport) && (
            <div className="mt-7 flex flex-wrap gap-2">
              {isDone && (
                <ButtonLink to={`/projects/${projectId}`} variant="primary" size="lg">
                  Go to the project
                </ButtonLink>
              )}
              {canExport && (
                <ButtonLink to={`/projects/${projectId}/export`} size="lg">
                  Export the labels
                </ButtonLink>
              )}
              {isDone && (
                <ButtonLink to="/" size="lg">
                  Your work
                </ButtonLink>
              )}
            </div>
          )}
        </header>
        <div className="mt-12 empty:hidden">
          {held.length > 0 && <MyTasks tasks={held} replace />}
          {ready.length > 0 && (
            <Section title="Ready for you">
              <div className={CARDS(ready.length)}>
                {ready.map((w) => (
                  <Ready key={w.project_id} work={w} />
                ))}
              </div>
            </Section>
          )}
        </div>
      </div>
    </main>
  );
}

const Ready = ({ work }: { work: Work }) => (
  <BigCard
    looks={work.up_next}
    to={`/projects/${work.project_id}`}
    modality={work.modality}
    title={work.project_name}
    note={<WorkNote work={work} />}
  >
    <WorkButtons work={work} replace />
  </BigCard>
);

function Today({
  here,
  all,
  project,
  to,
}: {
  here: number;
  all: number;
  project?: string;
  to: string;
}): ReactNode {
  if (!all) return null;
  if (!here) return `You finished ${plural(all, "task")} today.`;
  const elsewhere = all > here ? `, and ${plural(all, "task")} in all projects` : "";
  return (
    <>
      You finished{" "}
      <Link to={to} className="underline underline-offset-3 hover:text-ink">
        {plural(here, "task")} of {project}
      </Link>{" "}
      today{elsewhere}.
    </>
  );
}
