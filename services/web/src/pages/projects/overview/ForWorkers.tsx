/** What people who label or review see of a project: what to do, how, and nothing about others. */
import { LayoutGrid } from "lucide-react";
import { Link } from "react-router";
import { api } from "@/api/client";
import { cn } from "@/lib/cn";
import { count, plural } from "@/lib/format";
import { dueText, isOverdue, priorityText } from "@/pages/home/due";
import { toLabel, toReview, upTo } from "@/pages/home/Ready";
import { useProject } from "@/shell/project";
import { ButtonLink, Cover, LoadError, Markdown, Page, Skeleton, Waiting } from "@/ui";

const tasks = (n: number) => (n >= 1000 ? `${upTo(n)} tasks` : plural(n, "task"));

export function ForWorkers() {
  const project = useProject();
  const mine = { params: { query: { org_id: project.org_id } } };
  const work = api.useQuery("get", "/me/work", mine, { staleTime: 0 });
  const held = api.useQuery("get", "/me/tasks", mine, { staleTime: 0 });
  const last = api.useQuery("get", "/me/finished", {
    params: { query: { project_id: project.id, limit: 1 } },
  });
  const failed = [work, held].find((query) => query.error);

  const here = work.data?.find((w) => w.project_id === project.id);
  const begun = held.data?.filter((task) => task.project_id === project.id) ?? [];
  const returned = begun.filter((task) => task.returned);
  const started = begun.length - returned.length;
  const labeling = begun.some((task) => task.stage === "annotate");
  const reviewing = begun.some((task) => task.stage === "review");
  // What was taken a moment ago can still stand in line.
  const next = (here?.up_next ?? []).filter(
    ({ thumb_url, preview }) =>
      !begun.some((task) => task.thumb_url === thumb_url && task.preview === preview),
  );
  const label = here ? toLabel(here) : 0;
  const review = here ? toReview(here) : 0;
  const canLabel = labeling || label > 0;
  const canReview = reviewing || review > 0;
  const given = here ? here.assigned_to_annotate + here.assigned_to_review : 0;

  // The first of these is what counts now, and the others stand below it.
  const [now, ...more] = [
    returned.length > 0 && `${tasks(returned.length)} came back from a reviewer`,
    started > 0 && `${tasks(started)} you started`,
    review > 0 && `${tasks(review)} to review`,
    label > 0 && `${tasks(label)} to label`,
    given > 0 && `${count(given)} of them given to you`,
  ].filter((line) => typeof line === "string");
  const at = `/projects/${project.id}`;
  const finished = (last.data?.items.length ?? 0) > 0 && (
    <Link to={`${at}/finished`} className="underline underline-offset-3 hover:text-ink">
      {here?.submitted_today
        ? `You finished ${plural(here.submitted_today, "task")} today`
        : "What you finished"}
    </Link>
  );
  const canGrid = canLabel && here?.many_at_a_time;
  return (
    <Page title={project.name} description={project.description} width="text">
      {project.archived_at ? (
        <p className="text-body">This project is archived. It gives out no tasks.</p>
      ) : failed ? (
        <LoadError
          error={failed.error}
          retry={() => [work, held].forEach((query) => void query.refetch())}
        />
      ) : !work.data || !held.data ? (
        <Waiting>
          <Skeleton className="h-76 rounded-lg" />
        </Waiting>
      ) : here && now ? (
        <section className="flex overflow-hidden rounded-lg bg-surface shadow-card max-sm:flex-col">
          <Cover
            looks={[...begun, ...next]}
            modality={here.modality}
            room={3}
            className="min-h-76 flex-1 max-sm:h-52 max-sm:min-h-0 max-sm:flex-none"
          />
          <div className="flex min-w-0 flex-1 flex-col justify-between gap-6 p-6 max-sm:p-5">
            <div>
              <h2 className="text-balance font-[640] text-title leading-8 tracking-[-0.018em]">
                {now}
              </h2>
              {returned[0]?.returned_because && (
                <p className="mt-3 line-clamp-4 text-body [overflow-wrap:anywhere]">
                  “{returned[0].returned_because}”
                </p>
              )}
              <div className="mt-3 space-y-0.5 text-body text-ink-2">
                {more.map((line) => (
                  <p key={line}>{line}</p>
                ))}
                {here.priority !== 0 && (
                  <p className="first-letter:uppercase">{priorityText(here.priority)}</p>
                )}
                {here.due_at && (
                  <p
                    className={cn("first-letter:uppercase", isOverdue(here.due_at) && "text-warn")}
                  >
                    {dueText(here.due_at)}
                  </p>
                )}
                {finished && <p>{finished}</p>}
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              {canLabel && (
                <ButtonLink to={`${at}/label`} variant="primary" size="lg" className="grow">
                  {`${labeling ? "Continue" : "Start"} ${project.workflow.talk ? "talking" : "labeling"}`}
                </ButtonLink>
              )}
              {canReview && (
                <ButtonLink
                  to={`${at}/label?stage=review`}
                  size="lg"
                  variant={canLabel ? "secondary" : "primary"}
                  className="grow"
                >
                  {reviewing ? "Continue reviewing" : "Start reviewing"}
                </ButtonLink>
              )}
              {canGrid && (
                <ButtonLink to={`${at}/grid`} icon={LayoutGrid} size="lg" className="grow">
                  Many at a time
                </ButtonLink>
              )}
            </div>
          </div>
        </section>
      ) : (
        <div className="text-body">
          <p className="font-[620] text-heading">Nothing waits for you here right now.</p>
          {finished && <p className="mt-1 text-ink-2">{finished}</p>}
        </div>
      )}
      <article className="mt-12 max-w-[42rem] pb-10">
        <h2 className="mb-4 font-[640] text-title leading-8 tracking-[-0.018em]">How to label</h2>
        {project.instructions ? (
          <Markdown className="text-reading leading-[1.7] [&_li]:my-2.5">
            {project.instructions}
          </Markdown>
        ) : (
          <p className="text-body text-ink-2">
            Nobody has written instructions for this project yet. Ask in a comment on a task when
            something is not clear.
          </p>
        )}
      </article>
    </Page>
  );
}
