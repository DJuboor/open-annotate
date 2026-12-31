import { ChartColumn, Plus } from "lucide-react";
import { type ReactNode, useEffect, useRef } from "react";
import { Link } from "react-router";
import { useStore } from "zustand";
import { api, refresh, type Schemas } from "@/api/client";
import { waiting } from "@/editor/later";
import { cn } from "@/lib/cn";
import { percent, plural } from "@/lib/format";
import { DropToBegin } from "@/pages/projects/DropToBegin";
import { TileSkeletons } from "@/pages/projects/Tile";
import { isRunning, type Job } from "@/shell/Jobs";
import { useCan, useOrg } from "@/shell/me";
import { ButtonLink, Empty, LoadError, Notice, Page, Section, Skeleton, Waiting } from "@/ui";
import { Attention, disputed, NeedCard } from "./Attention";
import { type Held, MyTasks, NoteOf, taskAt, titleOf, useOpen } from "./MyTasks";
import { byUrgency } from "./order";
import { Projects } from "./Projects";
import { toLabel, toReview, type Work, WorkButtons, WorkNote } from "./Ready";
import { BigCard, CARDS } from "./Rows";
import { SpaceNotice } from "./SpaceNotice";
import { Start } from "./Start";
import { ToTry } from "./ToTry";

type Project = Schemas["ProjectOut"];

/** The first page: the one thing to do next, large, and below it everything that is under way. */
export default function Home() {
  const org = useOrg();
  const org_id = org.id;
  const create = useCan("project.create");
  const seesAll = useCan("projects.all");
  const adding = useSamplesJob(org_id);

  const always = { staleTime: 0, refetchInterval: adding ? 1500 : 15_000 };
  const mine = { params: { query: { org_id } } };
  const here = { params: { path: { org_id } } };
  const held = api.useQuery("get", "/me/tasks", mine, always);
  const answers = api.useQuery("get", "/me/answers", mine, always);
  const work = api.useQuery("get", "/me/work", mine, always);
  const overview = api.useQuery("get", "/orgs/{org_id}/overview", here, always);
  const projects = api.useQuery("get", "/orgs/{org_id}/projects", here, always);

  // Somebody whose projects are all archived is still in them, but no list above has them.
  const isIdle = !seesAll && work.data?.length === 0 && projects.data?.length === 0;
  const archived = api.useQuery(
    "get",
    "/orgs/{org_id}/projects",
    { params: { path: { org_id }, query: { archived: true } } },
    { enabled: isIdle },
  );

  const begun = useOpen(held.data ?? []);
  const unsent = useStore(waiting, (tasks) => tasks.size);
  const finished = work.data?.reduce((sum, w) => sum + w.submitted_today, 0) ?? 0;

  const all = [held, answers, work, overview, projects];
  const failed = all.find((q) => q.error && !q.data);
  // They are in projects and have no part in the work, such as a guest.
  const hasWork = !!work.data?.length || !!held.data?.length;
  const onlyLooks = !seesAll && !hasWork && !!projects.data?.length;
  const page = (children: ReactNode) => (
    <Page
      title={seesAll || onlyLooks ? org.name : "Your work"}
      description={
        finished > 0 && (
          <Link to="/finished" className="underline underline-offset-3 hover:text-ink">
            You finished {plural(finished, "task")} today
          </Link>
        )
      }
      actions={
        create &&
        !!projects.data?.length && (
          <ButtonLink to="/projects/new" icon={Plus}>
            <span className="max-sm:sr-only">New project</span>
          </ButtonLink>
        )
      }
    >
      {org.role === "owner" && <SpaceNotice />}
      {unsent > 0 && (
        <Notice className="mb-8" title={`${plural(unsent, "finished task")} not sent yet`}>
          Your work is kept in this browser and is sent as soon as there is a connection.
        </Notice>
      )}
      {children}
    </Page>
  );
  if (failed) {
    const retry = () => all.forEach((q) => void q.refetch());
    return page(<LoadError error={failed.error} retry={retry} />);
  }
  if (
    !held.data ||
    !answers.data ||
    !work.data ||
    !overview.data ||
    !projects.data ||
    archived.isLoading
  ) {
    return page(
      <Waiting>
        <Skeleton className="mb-12 h-64 w-full rounded-lg" />
        <TileSkeletons count={4} />
      </Waiting>,
    );
  }
  if (onlyLooks) {
    return page(
      <>
        <MyTasks tasks={[]} answers={answers.data} />
        <ForReaders projects={projects.data} />
      </>,
    );
  }
  if (!seesAll) {
    return page(
      <ForWorkers
        held={begun}
        answers={answers.data}
        work={work.data}
        projects={projects.data}
        disputed={overview.data.disputed}
        isFinished={isIdle && !!archived.data?.length}
      />,
    );
  }

  const attention = (
    <>
      <ToTry projects={projects.data} />
      <Attention overview={overview.data} projects={create ? projects.data : []} work={work.data} />
    </>
  );
  if (!projects.data.length && !adding) {
    return page(
      <div className="space-y-10">
        {attention}
        {create ? (
          <Start />
        ) : (
          <Empty title="No projects yet">
            Projects appear here when somebody who runs them adds one.
          </Empty>
        )}
      </div>,
    );
  }
  return page(
    <DropToBegin>
      {attention}
      {begun.length + answers.data.length > 0 && (
        <div className="mt-12 first:mt-0">
          <MyTasks tasks={begun} answers={answers.data} />
        </div>
      )}
      <div className="mt-12 first:mt-0">
        <Projects
          projects={projects.data}
          activity={overview.data.activity}
          work={work.data}
          adding={adding}
        />
      </div>
    </DropToBegin>,
  );
}

/** Somebody who labels: what came back first, then what is begun, then the most urgent project. */
function ForWorkers({
  held,
  answers,
  work,
  projects,
  disputed: open,
  isFinished,
}: {
  held: Held[];
  answers: Schemas["Answered"][];
  work: Work[];
  projects: Project[];
  disputed: Schemas["Disputed"][];
  /** They were in projects, and all of them are archived. */
  isFinished: boolean;
}) {
  const ready = work.filter((w) => toLabel(w) + toReview(w) > 0).sort(byUrgency);
  const task = held.find((t) => t.returned) ?? held[0];
  const looks = (w: Work) =>
    w.up_next.length ? w.up_next : (projects.find((p) => p.id === w.project_id)?.covers ?? []);
  if (!task && !answers.length && !ready.length && !open.length) {
    if (isFinished) {
      return (
        <Empty title="Your projects are finished">
          New tasks appear here when somebody adds you to another one.
        </Empty>
      );
    }
    return (
      <Empty title={projects.length ? "Nothing to do right now" : "You are in no project yet"}>
        {projects.length
          ? "New tasks appear here when data is added or a reviewer sends something back."
          : "Your tasks appear here once somebody who runs a project adds you to it."}
      </Empty>
    );
  }
  return (
    <>
      {task && (
        <div className={cn(CARDS(1), "mb-12")}>
          <BigCard looks={[task]} title={titleOf(task)} note={<NoteOf task={task} />}>
            <ButtonLink to={taskAt(task)} variant={task.returned ? "need" : "primary"} size="lg">
              {task.returned ? "Fix it" : "Continue"}
            </ButtonLink>
          </BigCard>
        </div>
      )}
      <MyTasks tasks={held.filter((t) => t !== task)} answers={answers} />
      {open.length > 0 && (
        <Section title="People gave different answers">
          <div className={CARDS(open.length)}>
            {open.map(disputed).map((need) => (
              <NeedCard key={need.id} need={need} />
            ))}
          </div>
        </Section>
      )}
      {ready.length > 0 && (
        <Section title="Ready for you">
          <div className={CARDS(ready.length)}>
            {ready.map((w) => (
              <BigCard
                key={w.project_id}
                looks={looks(w)}
                modality={w.modality}
                title={w.project_name}
                to={`/projects/${w.project_id}`}
                note={<WorkNote work={w} />}
              >
                <WorkButtons work={w} />
              </BigCard>
            ))}
          </div>
        </Section>
      )}
    </>
  );
}

/** Somebody who has no tasks: how far their projects are, and how good if they read numbers. */
function ForReaders({ projects }: { projects: Project[] }) {
  const readsReports = useCan("analytics.read");
  const at = (p: Project) => (readsReports ? `/projects/${p.id}/quality` : `/projects/${p.id}`);
  return (
    <Section
      title={readsReports ? "Reports" : "Your projects"}
      description={readsReports && "How much was done, by whom, and how much people agree."}
      actions={
        readsReports && (
          <ButtonLink to="/reports" variant="primary" icon={ChartColumn}>
            Open the reports
          </ButtonLink>
        )
      }
    >
      <div className={CARDS(projects.length)}>
        {projects.map((p) => (
          <BigCard
            key={p.id}
            looks={p.covers}
            modality={p.modality}
            title={p.name}
            to={at(p)}
            note={
              p.progress.total > 0 &&
              `${percent(p.progress.done / p.progress.total)} of ${plural(p.progress.total, "task")} done`
            }
          >
            <ButtonLink to={at(p)}>
              {readsReports ? "See the quality" : "See the progress"}
            </ButtonLink>
          </BigCard>
        ))}
      </div>
    </Section>
  );
}

/** The job that adds samples, while it runs. Shares its query with the ring in the rail. */
function useSamplesJob(org_id: string): Job | undefined {
  const { data } = api.useQuery("get", "/orgs/{org_id}/jobs", {
    params: { path: { org_id }, query: { active: true, limit: 20 } },
  });
  const job = data?.items.find((j) => j.kind === "samples.add" && isRunning(j));
  const wasRunning = useRef(false);
  useEffect(() => {
    if (wasRunning.current && !job) {
      void refresh("/orgs/{org_id}/projects", "/orgs/{org_id}/overview", "/me/work", "/me/tasks");
    }
    wasRunning.current = !!job;
  }, [job]);
  return job;
}
