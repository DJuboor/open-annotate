/** What needs the people who run projects. Everything here comes from the server's own counts. */
import {
  CircleAlert,
  CircleDashed,
  Clock,
  Eye,
  type LucideIcon,
  MessageSquare,
  Sparkles,
  Split,
  X,
} from "lucide-react";
import { type ReactNode, useState } from "react";
import type { Schemas } from "@/api/client";
import { cn } from "@/lib/cn";
import { count, plural } from "@/lib/format";
import { PHONE, useMedia } from "@/lib/media";
import { nameOfJob } from "@/shell/Jobs";
import { Ago, Button, ButtonLink, Cover, IconButton, type ItemLook } from "@/ui";
import { aboutDays, willBeLate } from "../projects/dates";
import { tasksAt } from "../projects/parts";
import { items } from "../projects/workflow";
import { dueText } from "./due";
import { toReview, type Work } from "./Ready";
import { BigCard, CARDS, Dots, Row, RowButton } from "./Rows";

type Overview = Schemas["Overview"];
type FailedJob = Schemas["FailedJob"];
type Project = Schemas["ProjectOut"];
const FEW = 4;

interface Need {
  id: string;
  icon: LucideIcon;
  bad?: boolean;
  /** People have to decide something, and not only to look. */
  decides?: boolean;
  /** The items it is about, or others of the same project. */
  looks?: ItemLook[];
  title: string;
  note: ReactNode;
  to?: string;
  action?: string;
  dismiss?: () => void;
}

/** What needs somebody. The first of it are cards with pictures, one on a phone and three elsewhere. */
export function Attention({
  overview,
  projects,
  work,
}: {
  overview: Overview;
  projects: Project[];
  work: Work[];
}) {
  const [all, setAll] = useState(false);
  const [hidden, hide] = useHidden();
  const cards = useMedia(PHONE) ? 1 : 3;
  const looksOf = (id: string) => projects.find((p) => p.id === id)?.covers;
  const [first, ...more] = overview.disputed.map(disputed);
  const needs: Need[] = [
    ...(first ? [first] : []),
    ...reviews(projects, work),
    ...overview.asked.map(asked),
    ...more,
    ...overdue(overview.overdue).map((n) => ({ ...n, looks: looksOf(n.projectId) })),
    ...later(projects),
    ...overview.failed_jobs
      .filter((job) => !hidden.includes(job.id))
      .map((job) => ({ ...failure(job), dismiss: () => hide(job.id) })),
    ...overview.sure_models.map((m) => ({
      id: `${m.project_id} ${m.origin}`,
      icon: Sparkles,
      looks: looksOf(m.project_id),
      title: `${m.origin} can finish part of ${plural(m.open, "open task")}`,
      note: `${m.project_name} · agrees with people at least 95% of the time where it is sure`,
      to: `/projects/${m.project_id}/models?origin=${encodeURIComponent(m.origin)}`,
      action: "Look at it",
    })),
    ...projects
      .filter((p) => p.progress.skipped > 0)
      .map((p) => ({
        id: `skipped ${p.id}`,
        icon: CircleDashed,
        looks: p.covers,
        title: plural(p.progress.skipped, "skipped task"),
        note: `${p.name} · open again or leave out`,
        to: `/projects/${p.id}/tasks?state=skipped`,
        action: "See tasks",
      })),
  ];
  if (!needs.length) return null;
  const large = needs.filter((n) => n.to && n.looks?.length).slice(0, cards);
  const others = needs.filter((n) => !large.includes(n));
  return (
    <div className="space-y-5">
      {large.length > 0 && (
        <div className={CARDS(large.length)}>
          {large.map((need) => (
            <NeedCard key={need.id} need={need} isFirst={need === large.find((n) => !n.decides)} />
          ))}
        </div>
      )}
      {others.length > 0 && (
        <div className="divide-y divide-line overflow-hidden rounded-lg bg-surface shadow-card">
          {(all ? others : others.slice(0, FEW)).map((need) => (
            <NeedRow key={need.id} need={need} />
          ))}
          {others.length > FEW && (
            <div className="p-2">
              <Button size="sm" variant="ghost" onClick={() => setAll(!all)}>
                {all ? "Show fewer" : `Show ${others.length - FEW} more`}
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function NeedCard({ need, isFirst }: { need: Need; isFirst?: boolean }) {
  return (
    <BigCard looks={need.looks ?? []} title={need.title} note={need.note}>
      <ButtonLink
        to={need.to!}
        variant={need.decides ? "need" : isFirst ? "primary" : "secondary"}
        aria-label={`${need.action}: ${need.title}`}
      >
        {need.action}
      </ButtonLink>
    </BigCard>
  );
}

/** Where people gave different answers, as the question that somebody has to decide. */
export const disputed = (d: Schemas["Disputed"]): Need => ({
  id: `disputed ${d.project_id}`,
  icon: Split,
  decides: true,
  looks: d.looks,
  title: d.title,
  note: `${d.project_name} · ${items(d.open, d.modality)}${
    d.groups > 1 ? ` in ${plural(d.groups, "group")}` : ""
  } ${d.open === 1 ? "needs" : "need"} a decision`,
  to: tasksAt(d.project_id, { doubt: d.doubt_id, view: "map", settle: "1" }),
  action: "Settle",
});

/** Comments of a project that wait for an answer, with the words of the one that waits longest. */
const asked = (a: Overview["asked"][number]): Need => ({
  id: `asked ${a.project_id}`,
  icon: MessageSquare,
  looks: a.looks,
  title: `${plural(a.count, "comment")} without an answer`,
  note: `${a.project_name} · ${a.asked_by?.name ?? "Somebody"}: “${a.body}”`,
  to: tasksAt(a.project_id, a.count === 1 ? { task: a.task_id } : { comments: "unanswered" }),
  action: "Answer",
});

function NeedRow({ need: { icon: Icon, ...need } }: { need: Need }) {
  return (
    <Row
      picture={
        need.looks?.length ? (
          <Cover looks={need.looks} room={1} className="size-11 rounded-sm" />
        ) : (
          <span
            className={cn(
              "grid size-11 shrink-0 place-items-center rounded-sm",
              need.bad ? "bg-bad-soft text-bad" : "bg-pressed text-ink-2",
            )}
          >
            <Icon aria-hidden className="size-4.5" />
          </span>
        )
      }
      title={need.title}
      note={need.note}
    >
      {need.to && need.action && (
        <RowButton to={need.to} label={`${need.action}: ${need.title}`}>
          {need.action}
        </RowButton>
      )}
      {need.dismiss && (
        <IconButton icon={X} label="Hide" onClick={need.dismiss} className="relative" />
      )}
    </Row>
  );
}

/** One row for each project, so that many late batches of one do not hide everything else. */
function overdue(batches: Overview["overdue"]): (Need & { projectId: string })[] {
  const projects = [...new Set(batches.map((b) => b.project_id))];
  return projects.map((id) => {
    const late = batches.filter((b) => b.project_id === id);
    const oldest = late.reduce((a, b) => (Date.parse(a.due_at) <= Date.parse(b.due_at) ? a : b));
    const { project_name, name, due_at } = oldest;
    const one = late.length === 1;
    const left = late.reduce((sum, b) => sum + b.left, 0);
    return {
      id: `overdue ${id}`,
      projectId: id,
      icon: Clock,
      bad: true,
      title: `${plural(left, "task")} overdue`,
      note: (
        <Dots>
          {[
            project_name,
            one ? name !== project_name && name : `${late.length} batches`,
            one ? dueText(due_at) : `the first ${dueText(due_at)}`,
          ]}
        </Dots>
      ),
      to: one
        ? `/projects/${id}/tasks?batch=${oldest.id}&state=todo&state=review`
        : `/projects/${id}`,
      action: one ? "See tasks" : "See batches",
    };
  });
}

/** Those that are in time today, but not at the pace of the last days. The latest come first. */
const later = (projects: Project[]): Need[] =>
  projects
    .map((p) => ({ p, days: willBeLate(p) }))
    .filter(({ days }) => days > 0)
    .sort((a, b) => b.days - a.days)
    .map(({ p, days }) => ({
      id: `later ${p.id}`,
      icon: Clock,
      looks: p.covers,
      title: `Will be ${aboutDays(days)} late at this pace`,
      note: `${p.name} · ${dueText(p.due_at!)}`,
      to: `/projects/${p.id}`,
      action: "Open",
    }));

/** One row for all reviews together. The projects below have a button each. */
function reviews(projects: Project[], work: Work[]): Need[] {
  const waiting = projects
    .filter((p) => p.progress.review > 0)
    .sort((a, b) => b.progress.review - a.progress.review);
  const [most, ...others] = waiting;
  if (!most) return [];
  const total = waiting.reduce((sum, p) => sum + p.progress.review, 0);
  const mine = work.filter((w) => toReview(w) > 0).sort((a, b) => toReview(b) - toReview(a))[0];
  return [
    {
      id: "reviews",
      icon: Eye,
      looks: mine?.up_next.length ? mine.up_next : most.covers,
      title: `${plural(total, "task")} ${total === 1 ? "waits" : "wait"} for a reviewer`,
      note: others.length
        ? `In ${count(waiting.length)} projects, most in ${most.name} (${count(most.progress.review)})`
        : most.name,
      to: mine
        ? `/projects/${mine.project_id}/label?stage=review`
        : `/projects/${most.id}/tasks?state=review`,
      action: mine ? "Review" : "See tasks",
    },
  ];
}

/** The page of a project on which people try again what failed. */
const PAGES: Record<string, string> = {
  "area.label": "tasks",
  "area.undo": "tasks",
  "batch.fill": "tasks",
  "labels.export": "export",
  "labels.import": "tasks",
  "objects.finish": "objects",
  "pictures.cut": "tasks",
  "project.answer": "models",
  "project.learn": "models",
  "project.suggest": "models",
  "project.train": "models",
  "project.workflow": "settings",
  "quality.recompute": "quality",
  "suggestions.accept": "models",
  "tasks.edit": "tasks",
};

function failure(job: FailedJob): Need {
  const page = PAGES[job.kind];
  const to = job.project_id
    ? `/projects/${job.project_id}${page ? `/${page}` : ""}`
    : job.dataset_id
      ? `/datasets/${job.dataset_id}`
      : undefined;
  return {
    id: job.id,
    icon: CircleAlert,
    bad: true,
    title: `${nameOfJob(job.kind)} failed`,
    note: (
      <Dots>
        {[
          job.project_name ?? job.dataset_name,
          job.error,
          <Ago key="when" value={job.finished_at ?? job.created_at} />,
        ]}
      </Dots>
    ),
    to,
    action: "Open",
  };
}

const HIDDEN = "oa-hidden-failures";

/** Failures somebody has seen and hidden, in this browser. The server forgets them after a week. */
function useHidden(): [string[], (id: string) => void] {
  const [ids, setIds] = useState<string[]>(() => {
    try {
      return JSON.parse(localStorage.getItem(HIDDEN) ?? "[]");
    } catch {
      return [];
    }
  });
  const hide = (id: string) => {
    const next = [...ids, id].slice(-200);
    localStorage.setItem(HIDDEN, JSON.stringify(next));
    setIds(next);
  };
  return [ids, hide];
}
