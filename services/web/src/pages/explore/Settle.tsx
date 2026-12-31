/**
 * Deciding a whole group of tasks at once. What somebody decides stays in the browser until they
 * settle it, see decided.ts.
 */
import { useEffect, useRef, useState } from "react";
import { count } from "@/lib/format";
import { PHONE, useMedia } from "@/lib/media";
import { useShortcuts } from "@/lib/shortcuts";
import { useProject } from "@/shell/project";
import {
  Button,
  Empty,
  LoadError,
  Sheet,
  Skeleton,
  TextButton,
  toast,
  toastError,
  Waiting,
} from "@/ui";
import { items as inItems } from "../projects/workflow";
import { Decide } from "./Decide";
import { type AllKept, decisionsOn, idsIn, useDecided } from "./decided";
import {
  AT_ONCE,
  type Decision,
  type Doubt,
  type DoubtTask,
  type Failed,
  type Side,
  save,
  settle,
  skip,
  unsettle,
  unskip,
  useDoubtTasks,
} from "./doubts";
import { Ring } from "./Needs";
import { OneByOne } from "./OneByOne";
import { KEY } from "./Piles";

export function Settle({
  doubt,
  number,
  next,
  onNext,
  onClose,
}: {
  doubt: Doubt;
  number: number;
  /** The group after this one, if one is open. */
  next: Doubt | undefined;
  onNext: () => void;
  onClose: () => void;
}) {
  const project = useProject();
  const { data, error, refetch } = useDoubtTasks(project.id, doubt.id);
  const mine = useDecided(project.id);
  // What was there at the start keeps its place, or photos would move while somebody looks at
  // them. Those that somebody decided elsewhere since then are gone.
  const [tasks, setTasks] = useState<DoubtTask[]>();
  /** How many of them the person had decided when they came back. */
  const [before, setBefore] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: only when the group was loaded
  useEffect(() => {
    if (!data) return;
    const open = new Map(data.items.map((t) => [t.task_id, t]));
    const old = idsIn(mine.kept, doubt.id);
    if (!data.next) mine.forget(old.filter((id) => !open.has(id)));
    if (!tasks) setBefore(old.filter((id) => open.has(id) && !mine.kept[id]!.isOpen).length);
    setTasks(tasks?.flatMap((t) => open.get(t.task_id) ?? []) ?? data.items);
  }, [data]);
  const sides =
    doubt.sides.length === 2 && doubt.question_id !== null
      ? (doubt.sides as [Side, Side])
      : undefined;
  const isUnusual = doubt.kind === "unusual";

  const chosen = decisionsOn(tasks ?? [], mine.kept);
  const decide = (task: DoubtTask, value: unknown) => mine.keep(doubt.id, task, value);
  const takeBack = (task: DoubtTask) =>
    task.proposed === null ? mine.forget([task.task_id]) : mine.leaveOpen(doubt.id, task);
  const startOver = () => {
    const were = pick(mine.kept, idsIn(mine.kept, doubt.id));
    mine.forget(Object.keys(were));
    setBefore(0);
    toast("Started over", { label: "Undo", run: () => mine.restore(were) });
  };

  const active = useActiveTime();
  const decisions: Decision[] = (tasks ?? []).flatMap((task) =>
    chosen.has(task.task_id) ? [{ task, value: chosen.get(task.task_id) }] : [],
  );
  const store = () => {
    if (!decisions.length) return;
    const each = active.current / decisions.length;
    const were = pick(
      mine.kept,
      decisions.map((d) => d.task.task_id),
    );
    save(doubt, decisions, (some) =>
      isUnusual ? skip(project.id, some) : settle(project.id, some, each * some.length),
    ).then((failed) => {
      const done = decisions.filter((d) => !failed.some((f) => f.task === d.task));
      mine.forget(done.map((d) => d.task.task_id));
      const which = inItems(done.length, project.modality);
      const run = () =>
        void (isUnusual ? takeIn(done) : undo(done)).then(() => mine.restore(were), toastError);
      if (done.length)
        toast(`${isUnusual ? "Skipped" : "Settled"} ${which}`, { label: "Undo", run });
      sayFailed(failed, "could not be settled");
    }, toastError);
    // Saving many takes seconds, and nobody has to watch.
    if (next) onNext();
    else onClose();
  };
  const takeIn = (done: Decision[]) =>
    unskip(project.id, done).then(() =>
      toast(`Took ${inItems(done.length, project.modality)} back in`),
    );
  const undo = (done: Decision[]) =>
    unsettle(project.id, done).then((failed) => {
      const back = done.length - failed.length;
      if (back) toast(`Took back the decision about ${inItems(back, project.modality)}`);
      sayFailed(failed, "could not be taken back");
    });
  const sayFailed = (failed: Failed[], what: string) => {
    if (!failed.length) return;
    const which = inItems(failed.length, project.modality);
    toast(`${which} ${what}. ${failed[0]!.why}`, undefined, "bad");
  };
  useShortcuts([{ ...KEY, keys: "mod+enter", label: "Save the decisions", run: store }]);

  const total = tasks?.length ?? doubt.open;
  const isPhone = useMedia(PHONE);
  // Those about an answer are decided here, and the others are looked at one by one.
  const asked = tasks?.filter((t) => t.question_id !== null) ?? [];
  const whole = tasks?.filter((t) => t.question_id === null) ?? [];
  const button = decisions.length > 0 && (
    <Button variant="need" size={isPhone ? "lg" : "md"} onClick={store}>
      {isUnusual ? "Skip" : "Settle"} {decisions.length < total && `${count(decisions.length)} of `}
      {count(total)}
    </Button>
  );
  return (
    <Sheet
      open
      onOpenChange={(open) => !open && onClose()}
      title={
        <span className="flex items-center gap-3">
          <Ring number={number} state="current" />
          <span className="truncate">{doubt.title}</span>
        </span>
      }
      actions={!isPhone && <span className="mr-1">{button}</span>}
      className="w-auto max-sm:h-[96dvh] sm:left-2.5 md:left-21"
    >
      <div className="max-sm:flex max-sm:min-h-full max-sm:flex-col">
        {error && !tasks ? (
          <Empty
            title="This group is not there any more"
            action={<Button onClick={onClose}>Close</Button>}
          >
            The labels have changed, and the groups with them.
          </Empty>
        ) : !tasks ? (
          <Waiting>
            <div className="grid gap-4 md:grid-cols-2">
              <Skeleton className="h-[50vh] w-full rounded-lg" />
              <Skeleton className="h-48 w-full rounded-lg" />
            </div>
          </Waiting>
        ) : !tasks.length ? (
          <Empty
            title="Nothing left in this group"
            action={
              next ? (
                <Button variant="primary" onClick={onNext}>
                  Go to the next group
                </Button>
              ) : (
                <Button onClick={onClose}>Close</Button>
              )
            }
          >
            Somebody has decided all of them.
          </Empty>
        ) : (
          <div className="space-y-8">
            {before > 0 && (
              <p className="num mb-3 text-ink-2 text-small">
                You had decided {count(before)} of these.{" "}
                <TextButton onClick={startOver}>Start over</TextButton>
              </p>
            )}
            {asked.length > 0 && (
              <Decide
                doubt={doubt}
                sides={sides}
                tasks={asked}
                chosen={chosen}
                onDecide={decide}
                onTakeBack={takeBack}
              />
            )}
            {whole.length > 0 && (
              <OneByOne
                doubt={doubt.id}
                isUnusual={isUnusual}
                hasKeys={asked.every((t) => chosen.has(t.task_id))}
                tasks={whole}
                chosen={chosen}
                onRight={(task) => decide(task, undefined)}
                onTakeBack={takeBack}
              />
            )}
          </div>
        )}
        {error && tasks && <LoadError error={error} retry={refetch} />}
        {tasks && doubt.open > AT_ONCE && (
          <p className="mt-6 text-ink-3 text-small">
            These are the first {count(AT_ONCE)} of {count(doubt.open)}. The others follow after
            them.
          </p>
        )}
        {isPhone && button && (
          <div className="sticky -bottom-6 -mx-5 mt-auto -mb-6 grid bg-raised px-5 pt-3 pb-5">
            {button}
          </div>
        )}
      </div>
    </Sheet>
  );
}

const pick = (kept: AllKept, ids: string[]): AllKept =>
  Object.fromEntries(ids.flatMap((id) => (kept[id] ? [[id, kept[id]]] : [])));

/** Milliseconds that somebody was at it. Pauses of more than half a minute do not count. */
function useActiveTime() {
  const active = useRef(0);
  useEffect(() => {
    let last = Date.now();
    const seen = () => {
      const now = Date.now();
      active.current += Math.min(now - last, 30_000);
      last = now;
    };
    const events = ["pointerdown", "pointermove", "keydown", "wheel"] as const;
    for (const e of events) window.addEventListener(e, seen, { passive: true });
    return () => {
      for (const e of events) window.removeEventListener(e, seen);
    };
  }, []);
  return active;
}
