/** The labels an item has in each project, and which of them are drawn over it. */
import { useQuery } from "@tanstack/react-query";
import { ArrowUpRight, ChevronDown } from "lucide-react";
import { useMemo, useState } from "react";
import { Link } from "react-router";
import { api, type Schemas } from "@/api/client";
import { cn } from "@/lib/cn";
import { count, firstName } from "@/lib/format";
import { useProjectQuery } from "@/shell/project";
import { Avatar, Badge, Skeleton, StateLabel, Swatch } from "@/ui";
import { said } from "./said";
import type { ItemDetail } from "./words";

type Use = ItemDetail["uses"][number];
type LabelSet = Schemas["LabelSet"];

export interface Shown {
  sets: LabelSet[];
  /** The one that is drawn: the finished labels, until somebody chooses other ones. */
  set: LabelSet | undefined;
  schema: Schemas["LabelSchema"] | undefined;
  isPending: boolean;
  choose: (assignmentId: string) => void;
}

export const labelsOf = (taskId: string) =>
  api.queryOptions("get", "/tasks/{task_id}/labels", { params: { path: { task_id: taskId } } });

/** The labels of a task, those that count first. */
export function useLabelsOf(use: Use | undefined): Shown {
  const [chosen, choose] = useState<string | null>(null);
  const project = useProjectQuery(use?.project_id);
  const labels = useQuery({
    ...labelsOf(use?.task_id ?? ""),
    enabled: !!use && use.state !== "todo",
  });
  const sets = useMemo(
    () =>
      (labels.data ?? [])
        .filter((s) => s.is_final || s.state === "submitted")
        .toSorted((a, b) => Number(b.is_final) - Number(a.is_final)),
    [labels.data],
  );
  return {
    sets,
    set: sets.find((s) => s.assignment_id === chosen) ?? sets[0],
    schema: project.data?.label_schema,
    isPending: !!use && use.state !== "todo" && (labels.isLoading || project.isLoading),
    choose,
  };
}

export function Labeled({
  uses,
  open,
  onOpen,
  shown,
}: {
  uses: Use[];
  /** The task whose labels are shown. */
  open: string | null;
  onOpen: (taskId: string | null) => void;
  shown: Shown;
}) {
  if (!uses.length) return <p className="text-ink-3 text-small">In no project</p>;
  return (
    <ul className="divide-y divide-line">
      {uses.map((use) => {
        const isOpen = use.task_id === open;
        return (
          <li key={use.task_id}>
            <div className="flex min-h-11 items-center gap-2">
              <button
                type="button"
                aria-expanded={isOpen}
                onClick={() => onOpen(isOpen ? null : use.task_id)}
                className="flex min-w-0 flex-1 items-center gap-2 self-stretch text-left"
              >
                <ChevronDown
                  aria-hidden
                  className={cn(
                    "size-4 shrink-0 text-ink-3 transition-transform",
                    !isOpen && "-rotate-90",
                  )}
                />
                <span className="min-w-0 flex-1 truncate font-[560] text-body">
                  {use.project_name}
                </span>
                {use.is_gold ? <Badge>Known answer</Badge> : <StateLabel state={use.state} />}
              </button>
              <Link
                to={`/tasks/${use.task_id}`}
                aria-label={`Open the task in ${use.project_name}`}
                title="Open the task"
                className="grid size-8 shrink-0 place-items-center rounded-sm text-ink-3 hover:bg-hover hover:text-ink pointer-coarse:size-11"
              >
                <ArrowUpRight className="size-4" aria-hidden />
              </Link>
            </div>
            {isOpen && <What shown={shown} />}
          </li>
        );
      })}
    </ul>
  );
}

/** Whose labels, and what they say. */
function What({ shown: { sets, set, schema, isPending, choose } }: { shown: Shown }) {
  if (isPending) return <Skeleton className="mb-3 ml-6 h-14" />;
  if (!set || !schema) return <p className="pb-3 pl-6 text-ink-3 text-small">Not labeled yet</p>;
  const { things, answers } = said(set.annotations, schema);
  const whose = (s: LabelSet) => s.user?.name ?? s.origin ?? "Somebody";
  return (
    <div className="pb-4 pl-6 text-small">
      {sets.length > 1 ? (
        <fieldset aria-label="Whose labels" className="-ml-1 mb-2.5 flex flex-wrap gap-1">
          {sets.map((s) => (
            <button
              key={s.assignment_id}
              type="button"
              aria-pressed={s === set}
              onClick={() => choose(s.assignment_id)}
              className={cn(
                "flex h-8 items-center gap-1.5 rounded-full pr-3 pl-1 transition-colors pointer-coarse:h-10",
                s === set ? "bg-accent-soft text-accent-ink" : "text-ink-2 hover:bg-hover",
              )}
            >
              <Avatar name={whose(s)} size="sm" isOnlyName={s.user?.has_account === false} />
              {firstName(whose(s))}
              {s.is_final && <span className="text-ink-3">final</span>}
            </button>
          ))}
        </fieldset>
      ) : (
        <p className="mb-2 text-ink-3">By {whose(set)}</p>
      )}
      {!things.length && !answers.length && <p className="text-ink-2">Nothing to label here</p>}
      <ul className="space-y-1.5">
        {things.map((t) => (
          <li key={t.id} className="flex items-center gap-2">
            <Swatch color={t.color ?? "var(--ink-3)"} />
            <span className="min-w-0 flex-1 truncate">{t.name}</span>
            <span className="num text-ink-3">{count(t.count)}</span>
          </li>
        ))}
        {answers.map((a) => (
          <li key={a.id}>
            <span className="text-ink-3">{a.question}</span>
            <span dir="auto" className="block font-[540] [overflow-wrap:anywhere]">
              {a.answer}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
