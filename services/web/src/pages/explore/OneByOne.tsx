/** The tasks of a group that no single answer decides: each is opened, or right as it is. */
import { Check, X } from "lucide-react";
import { useRef, useState } from "react";
import { useNavigate } from "react-router";
import { workAt } from "@/editor/addresses";
import { cn } from "@/lib/cn";
import { useShortcuts } from "@/lib/shortcuts";
import { useCanInProject, useProject } from "@/shell/project";
import { Button, ButtonLink, ItemName, Kbd, SoundPlayer, Swatch, Thumb } from "@/ui";
import { Preview } from "../datasets/preview/Preview";
import { partOf } from "../datasets/said";
import type { DoubtTask } from "./doubts";
import { KEY } from "./Piles";
import { ratioOf } from "./shape";

export function OneByOne({
  doubt,
  isUnusual,
  hasKeys,
  tasks,
  chosen,
  onRight,
  onTakeBack,
}: {
  /** The id of the group. */
  doubt: string;
  /** Nobody has labeled them, and the question is whether they belong here. */
  isUnusual: boolean;
  /** Whether nothing above them needs the keys. */
  hasKeys: boolean;
  tasks: DoubtTask[];
  chosen: ReadonlyMap<string, unknown>;
  onRight: (task: DoubtTask) => void;
  onTakeBack: (task: DoubtTask) => void;
}) {
  const labels = useCanInProject("task.annotate");
  const manages = useCanInProject("project.manage");
  const go = useNavigate();
  const canSay = !isUnusual || manages;
  const say = isUnusual ? "Leave out" : "Right as it is";
  const open = isUnusual && labels ? "Label" : "Open";
  const toggle = (task: DoubtTask) => (chosen.has(task.task_id) ? onTakeBack(task) : onRight(task));
  const [at, setAt] = useState<number>();
  const list = useRef<HTMLUListElement>(null);
  const move = (to: number) => {
    const next = Math.min(Math.max(to, 0), tasks.length - 1);
    setAt(next);
    list.current?.children[next]?.scrollIntoView({ block: "nearest" });
  };
  const current = tasks[at ?? 0];
  useShortcuts(
    [
      { ...KEY, keys: "arrowright", label: "Next", repeat: true, run: () => move((at ?? -1) + 1) },
      {
        ...KEY,
        keys: "arrowleft",
        label: "Previous",
        repeat: true,
        run: () => move((at ?? 1) - 1),
      },
      {
        ...KEY,
        keys: "1",
        label: say,
        run: () => {
          if (!current || !canSay) return;
          toggle(current);
          if (!chosen.has(current.task_id)) move((at ?? 0) + 1);
        },
      },
      {
        ...KEY,
        keys: "o",
        label: open,
        run: () => current && go(addressOf(current)),
      },
    ],
    hasKeys && !!current,
  );
  const addressOf = ({ task_id, state }: DoubtTask) =>
    isUnusual && labels
      ? workAt(task_id, "annotate", doubt)
      : state === "review"
        ? workAt(task_id, "review", doubt)
        : `/tasks/${task_id}`;
  return (
    <section>
      <p className="mb-5 max-w-2xl text-pretty text-body text-ink-2">
        {isUnusual
          ? "Nothing else in the data looks like these, and nobody has labeled them. Label them, or leave out those that do not belong."
          : "Each shows the labels that stay when you say that it is right as it is. Open those that need a change."}
      </p>
      <ul ref={list} className="grid gap-x-4 gap-y-6 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
        {tasks.map((task, i) => {
          const isRight = chosen.has(task.task_id);
          const isCurrent = hasKeys && i === at;
          return (
            <li
              key={task.task_id}
              aria-current={isCurrent || undefined}
              className="flex min-w-0 scroll-my-4 flex-col rounded-md outline-offset-4 aria-[current]:outline-2 aria-[current]:outline-need"
            >
              <div className={cn("transition-opacity", isRight && "opacity-45")}>
                <Look task={task} isCurrent={i === (at ?? 0)} />
                <ItemName name={task.item.key} className="mt-2 text-caption text-ink-3" />
                {task.kept && <Stays kept={task.kept} task={task} />}
              </div>
              <div className="mt-auto flex gap-2 pt-2.5 [&>*]:flex-1">
                <ButtonLink size="sm" to={addressOf(task)}>
                  {open}
                  {isCurrent && <Kbd keys="o" />}
                </ButtonLink>
                {canSay && (
                  <Button
                    size="sm"
                    icon={isUnusual ? X : Check}
                    aria-pressed={isRight}
                    variant={isRight ? "primary" : "secondary"}
                    onClick={() => toggle(task)}
                  >
                    {say}
                    {isCurrent && <Kbd keys="1" />}
                  </Button>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** The item, with the labels drawn on it that stay. */
function Look({
  task: { item, kept, url, content },
  isCurrent,
}: {
  task: DoubtTask;
  isCurrent: boolean;
}) {
  const { label_schema: schema } = useProject();
  if (!kept?.labels.some((label) => label.kind !== "answer"))
    return item.modality === "audio" ? (
      <SoundPlayer recording={item} hasKey={isCurrent} />
    ) : (
      <span
        className="block"
        // Two clips side by side stay whole, and of a tall page there is a square.
        style={{ aspectRatio: Math.max(ratioOf([item]), 1) }}
      >
        <Thumb item={item} className="size-full rounded-md" />
      </span>
    );
  return (
    <div className="relative aspect-4/3 w-full overflow-auto rounded-md bg-sunken">
      <Preview small item={{ ...item, url, content }} drawn={{ labels: kept.labels, schema }} />
    </div>
  );
}

const SHOWN = 4;
type Said = DoubtTask["said"][number];
const isAbout = (a: Said, b: Said) => a.question_id === b.question_id && a.target === b.target;

/** What stays, with how many people said it. What people differ about comes first. */
function Stays({ kept, task }: { kept: NonNullable<DoubtTask["kept"]>; task: DoubtTask }) {
  const { label_schema: schema } = useProject();
  const questions = schema.questions ?? [];
  const titleOf = (id: string | null) => questions.find((q) => q.id === id)?.title;
  const names = new Set(task.said.flatMap((s) => s.people.map((p) => p.id)));
  const people = Math.max(names.size, ...task.said.map((s) => s.count));
  const said = kept.said.toSorted((a, b) => a.count - b.count);
  // Without these, nobody would notice what only somebody else said or drew.
  const others = task.said.filter((s) => !said.some((k) => isAbout(k, s) && k.text === s.text));
  const drawn = others.filter((s) => s.question_id === null);
  return (
    <ul className="mt-1 space-y-1 text-small">
      {!said.length && <li className="text-ink-2">No labels</li>}
      {said.slice(0, SHOWN).map((s, i) => (
        <li key={i} className="flex flex-wrap items-baseline gap-x-2">
          {s.color && <Swatch color={s.color} className="self-center" />}
          {s.question_id && questions.length > 1 && (
            <span className="min-w-0 truncate text-ink-3">
              {titleOf(s.question_id)}
              {s.target && ` (${partOf(s.target)})`}
            </span>
          )}
          <span className="max-w-3/5 shrink-0 truncate">{s.text}</span>
          {s.count < people && (
            <span
              className="num ml-auto shrink-0 text-ink-3"
              title={s.people.map((p) => p.name).join(", ")}
            >
              {s.count} of {people}
            </span>
          )}
          {s.question_id &&
            others
              .filter((o) => isAbout(o, s))
              .map((o) => (
                <span key={o.text} className="w-full truncate text-ink-3">
                  {o.people.map((p) => p.name).join(", ")}: {o.text}
                </span>
              ))}
        </li>
      ))}
      {said.length > SHOWN && <li className="text-ink-3">and {said.length - SHOWN} more</li>}
      {drawn.length > 0 && (
        <li className="line-clamp-2 text-ink-3">
          Others marked {[...new Set(drawn.map((s) => s.text))].join(", ")}
        </li>
      )}
    </ul>
  );
}
