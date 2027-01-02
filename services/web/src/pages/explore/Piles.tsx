/** The tasks of a group that have an answer, lying together with those that have the same. */
import { ArrowRight } from "lucide-react";
import { type CSSProperties, type ReactNode, useState } from "react";
import { count } from "@/lib/format";
import { PHONE, useMedia } from "@/lib/media";
import { Info, Segmented, Swatch, TextButton, Thumb, toast } from "@/ui";
import type { DoubtTask, Side } from "./doubts";

/** The keys of a group that is being settled. */
export const KEY = { group: "Settle", inSheet: true };

/** The same for the same answer. Several options have no order. */
export const keyOf = (value: unknown): string =>
  JSON.stringify(Array.isArray(value) ? value.toSorted() : value);
export const same = (a: unknown, b: unknown) => keyOf(a) === keyOf(b);

/** Whether an item is something to read, of which a small picture says nothing. */
export const isText = ({ item }: DoubtTask) => !item.thumb_url && !!item.preview;

/** What people answered to the question that a task is about, the most frequent first. */
export const givenIn = (task: DoubtTask) =>
  task.said
    .filter((s) => s.question_id === task.question_id && s.target === task.target && s.count > 0)
    .sort((a, b) => b.count - a.count);

/** The fewer there are, the larger they can be. */
const sizeFor = (n: number) => (n <= 14 ? "12rem" : n <= 50 ? "9.5rem" : "7.5rem");

interface Decided {
  tasks: DoubtTask[];
  /** What is decided about them. Those without a decision are in no pile. */
  chosen: ReadonlyMap<string, unknown>;
  /** Who suggests something else than people said, such as "Similar images". */
  other?: string;
  onDecide: (task: DoubtTask, value: unknown) => void;
  onAgain: (task: DoubtTask) => void;
}

/** Between two answers. A click puts a photo on the other side. */
export function TwoPiles({
  sides,
  tasks,
  chosen,
  other: who,
  onDecide,
  onAgain,
}: Decided & {
  sides: [Side, Side];
}) {
  const [shown, setShown] = useState<"0" | "1">("0");
  const isPhone = useMedia(PHONE);
  const decided = tasks.filter((t) => chosen.has(t.task_id));
  const pileOf = (value: unknown) => decided.filter((t) => same(chosen.get(t.task_id), value));
  const others = decided.filter((t) => !sides.some((s) => same(chosen.get(t.task_id), s.value)));
  const piles = sides.map((side, i) => ({ side, other: sides[1 - i]!, tasks: pileOf(side.value) }));
  return (
    <All of={tasks} does="to move">
      {isPhone && (
        <Segmented
          aria-label="Answer"
          className="mb-4 flex w-full"
          value={shown}
          onChange={setShown}
          options={piles.map(({ side, tasks }, i) => ({
            value: String(i) as "0" | "1",
            label: `${side.name} ${count(tasks.length)}`,
          }))}
        />
      )}
      <div className="grid gap-8 md:grid-cols-2">
        {piles.map(({ side, other, tasks }, i) => {
          if (isPhone && shown !== String(i)) return null;
          const all = () => {
            for (const task of tasks) onDecide(task, other.value);
          };
          return (
            <Pile
              key={i}
              name={side.name}
              color={side.color}
              tasks={tasks}
              note={who && i === 0 && `${who}: ${other.name}`}
              hint={`Move to ${other.name}`}
              onClick={(task) => onDecide(task, other.value)}
            >
              {tasks.length > 1 && (
                <TextButton className="text-small" onClick={all}>
                  All are {other.name}
                </TextButton>
              )}
            </Pile>
          );
        })}
      </div>
      {others.length > 0 && (
        <div className="mt-8">
          <Pile name="Something else" tasks={others} hint="Decide again" onClick={onAgain} />
        </div>
      )}
    </All>
  );
}

/**
 * One for each answer, the largest first. A click opens a photo again. Those for which others
 * suggest the same are together, so that one press takes it for all of them.
 */
export function Piles({
  tasks,
  chosen,
  nameOf,
  colorOf,
  other,
  onDecide,
  onAgain,
}: Decided & {
  nameOf: (task: DoubtTask, value: unknown) => string;
  colorOf: (task: DoubtTask, value: unknown) => string | null;
}) {
  const piles = new Map<string, DoubtTask[]>();
  for (const task of tasks) {
    if (!chosen.has(task.task_id)) continue;
    const value = chosen.get(task.task_id);
    const others = same(value, task.suggested) ? null : task.suggested;
    const key = `${task.question_id} ${keyOf(value)} ${keyOf(others)}`;
    piles.set(key, [...(piles.get(key) ?? []), task]);
  }
  if (!piles.size) return null;
  return (
    <All of={tasks} does="decide again">
      <div className="grid gap-8 md:grid-cols-2">
        {[...piles]
          .sort(([, a], [, b]) => b.length - a.length)
          .map(([key, some]) => {
            const [first] = some as [DoubtTask];
            const value = chosen.get(first.task_id);
            const { suggested } = first;
            const isElse = suggested !== null && !same(value, suggested);
            return (
              <Pile
                key={key}
                name={nameOf(first, value)}
                color={colorOf(first, value)}
                tasks={some}
                note={isElse && `${other}: ${nameOf(first, suggested)}`}
                hint="Decide again"
                onClick={onAgain}
              >
                {isElse && (
                  <TextButton
                    className="text-small"
                    onClick={() => {
                      const put = (value: unknown) => {
                        for (const task of some) onDecide(task, value);
                      };
                      put(suggested);
                      const run = () => put(value);
                      toast(`Put ${count(some.length)} under ${nameOf(first, suggested)}`, {
                        label: "Undo",
                        run,
                      });
                    }}
                  >
                    {some.length > 1 ? "All are" : "It is"} {nameOf(first, suggested)}
                  </TextButton>
                )}
              </Pile>
            );
          })}
      </div>
    </All>
  );
}

const All = ({ of, does, children }: { of: DoubtTask[]; does: string; children: ReactNode }) => (
  <section aria-label="What is decided" style={{ "--tile": sizeFor(of.length) } as CSSProperties}>
    <p className="mb-5 text-ink-2 text-small">
      {useMedia(PHONE) ? "Tap" : "Click"} {does}{" "}
      <Info>
        Each lies where {of.some(isByMany) ? "most people" : "the person who labeled it"}, or you,
        put it.
      </Info>
    </p>
    {children}
  </section>
);

const isByMany = (task: DoubtTask) => givenIn(task).reduce((n, s) => n + s.count, 0) > 1;

function Pile({
  name,
  color,
  tasks,
  note,
  hint,
  children,
  onClick,
}: {
  name: string;
  color?: string | null;
  tasks: DoubtTask[];
  /** What others say about them. */
  note?: ReactNode;
  /** What a click on one of them does. */
  hint: string;
  /** What can be done with all of them, at the right. */
  children?: ReactNode;
  onClick: (task: DoubtTask) => void;
}) {
  return (
    <div className="min-w-0">
      <header className="mb-2.5 flex flex-wrap items-center gap-x-2.5 gap-y-1">
        {color && <Swatch color={color} className="size-3" />}
        <h3 className="min-w-0 truncate font-[620] text-body">{name}</h3>
        <span className="num text-ink-3 text-small">{count(tasks.length)}</span>
        <span className="ml-auto flex shrink-0 items-center gap-3">
          {tasks.length > 0 && note && <span className="text-ink-2 text-small">{note}</span>}
          {children}
        </span>
      </header>
      {tasks.length ? (
        <Tiles tasks={tasks} hint={hint} onClick={onClick} />
      ) : (
        <p className="rounded-md border border-line-2 border-dashed px-4 py-8 text-center text-ink-3 text-small">
          None of them
        </p>
      )}
    </div>
  );
}

function Tiles({
  tasks,
  hint,
  onClick,
}: {
  tasks: DoubtTask[];
  hint: string;
  onClick: (task: DoubtTask) => void;
}) {
  if (tasks.every(isText)) {
    return (
      <ul className="-mx-2.5">
        {tasks.map((task) => (
          <li key={task.task_id}>
            <button
              type="button"
              title={hint}
              onClick={() => onClick(task)}
              className="group flex w-full items-start gap-3 rounded-sm px-2.5 py-2 text-left transition-colors hover:bg-hover"
            >
              <span
                dir="auto"
                className="line-clamp-3 min-w-0 flex-1 text-body leading-snug [overflow-wrap:anywhere]"
              >
                {task.item.preview}
              </span>
              <span className="num shrink-0 pt-0.5 text-caption text-ink-3">{votesOf(task)}</span>
              <ArrowRight
                aria-hidden
                className="mt-0.5 size-4 shrink-0 text-ink-3 opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100 pointer-coarse:opacity-100"
              />
            </button>
          </li>
        ))}
      </ul>
    );
  }
  return (
    <div className="grid grid-cols-[repeat(auto-fill,minmax(min(var(--tile),40%),1fr))] gap-1.5">
      {tasks.map((task) => (
        <button
          key={task.task_id}
          type="button"
          title={`${task.item.key}. ${hint}`}
          aria-label={`${task.item.key}. ${hint}`}
          onClick={() => onClick(task)}
          className="group relative rounded-sm transition-[scale] active:scale-[0.96]"
        >
          <Thumb item={task.item} className="aspect-square w-full rounded-sm" />
          <span
            aria-hidden
            className="num absolute bottom-1.5 left-1.5 rounded-xs bg-raised/88 px-1.5 text-micro text-ink-2"
          >
            {votesOf(task)}
          </span>
          <span
            aria-hidden
            className="absolute right-1.5 bottom-1.5 grid size-7 place-items-center rounded-full bg-raised opacity-0 shadow-pop transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100"
          >
            <ArrowRight className="size-4" />
          </span>
        </button>
      ))}
    </div>
  );
}

/** "2 : 1", the most first. */
const votesOf = (task: DoubtTask): string =>
  givenIn(task)
    .map((s) => s.count)
    .join(" : ");
