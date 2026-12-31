/** What needs a person to decide in a project: groups of the same question, worked through in order. */
import { Check } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/lib/cn";
import { count, percent, plural, these } from "@/lib/format";
import { useCanInProject, useProject } from "@/shell/project";
import { Button, LoadError, Skeleton, Swatch, Thumb, Waiting } from "@/ui";
import { items } from "../projects/workflow";
import { idsIn, useDecided } from "./decided";
import { type Doubt, type Doubts, useSaving } from "./doubts";
import { PanelHead } from "./Panel";

/** Why a group is here, when it is not that people gave different answers. */
const WHY: Record<Doubt["kind"], string | null> = {
  differ: null,
  unlike_neighbors: "What looks most like this has the other answer.",
  model: "Nobody disagreed, but a model that is usually right does.",
  unusual: "Nothing else in the data looks like this. Decide whether it belongs in it.",
};

/** From how many times on it is worth saying. Two answers that nothing links are at 1. */
const MANY = 1.75;

/** The groups as a sentence: how many need a decision, and in how many groups. */
export function inWords(found: Doubts, modality: Parameters<typeof items>[1]): string {
  const groups = found.doubts.filter((d) => d.open > 0).length;
  if (!groups) return "Everything that people labeled differently is decided.";
  return `${items(found.open, modality)} in ${plural(groups, "group")} ${found.open === 1 ? "needs" : "need"} somebody to decide.`;
}

export function Needs({
  found,
  error,
  retry,
  current,
  beside,
  otherwise,
  onChoose,
  onSettle,
}: {
  found: Doubts | undefined;
  error: unknown;
  retry: () => void;
  /** The group that is open. */
  current: Doubt | undefined;
  /** What stands beside the title, where there is no other room for it. */
  beside?: ReactNode;
  /** What stands here when there is nothing to check. */
  otherwise?: ReactNode;
  onChoose: (doubt: Doubt | null) => void;
  onSettle: (doubt: Doubt) => void;
}) {
  const project = useProject();
  if (error && !found) {
    return (
      <div className="p-4">
        <LoadError error={error} retry={retry} />
      </div>
    );
  }
  if (!found?.computed_at) {
    return (
      <>
        <PanelHead title="Needs checking" note={beside} />
        <Waiting>
          <div className="space-y-3 px-4 pt-1 pb-5">
            <Skeleton className="w-4/5" />
            <Skeleton className="h-28 w-full rounded-md" />
            <Skeleton className="h-9 w-full" />
            <Skeleton className="h-9 w-full" />
          </div>
        </Waiting>
      </>
    );
  }
  const { doubts, settled, open } = found;
  // The first is open from the start, to show what a group is and what can be done with it.
  const first = doubts.find((d) => d.open);
  const done = doubts.filter((d) => !d.open).length;
  if (!doubts.length) return otherwise;
  const all = settled + open;
  return (
    <>
      <PanelHead
        title="Needs checking"
        note={beside || (done > 0 && `${count(done)} of ${count(doubts.length)} done`)}
      />
      <div className="px-4 pb-2">
        <p className="text-pretty text-ink-2 text-small">{inWords(found, project.modality)}</p>
        {settled > 0 && (
          <span
            role="img"
            aria-label={`${percent(settled / all)} of the different answers are decided`}
            className="mt-3 block h-1.5 overflow-hidden rounded-full bg-pressed"
          >
            <span
              className="block h-full rounded-full bg-accent transition-[width] duration-700"
              style={{ width: `${(settled / all) * 100}%` }}
            />
          </span>
        )}
      </div>
      <ol className="px-1.5 pb-2">
        {doubts.map((doubt, i) => (
          <li key={doubt.id}>
            <Group
              doubt={doubt}
              number={i + 1}
              isChosen={doubt.id === current?.id}
              isOpen={doubt.id === (current ?? first)?.id}
              onChoose={() => onChoose(doubt.id === current?.id ? null : doubt)}
              onSettle={() => onSettle(doubt)}
            />
          </li>
        ))}
      </ol>
    </>
  );
}

/** A number in a ring. The mark on the map with the same number is the same group. */
export function Ring({ number, state }: { number: number; state: "open" | "current" | "done" }) {
  return (
    <span
      aria-hidden
      className={cn(
        "num grid size-7 shrink-0 place-items-center rounded-full border-2 font-[640] text-caption",
        state === "open" && "border-need text-need-ink",
        state === "current" && "border-need bg-need text-on-need",
        state === "done" && "border-transparent bg-accent-soft text-accent-ink",
      )}
    >
      {state === "done" ? <Check className="size-3.5" strokeWidth={2.75} /> : number}
    </span>
  );
}

function Group({
  doubt,
  number,
  isChosen,
  isOpen,
  onChoose,
  onSettle,
}: {
  doubt: Doubt;
  number: number;
  /** The map shows where its tasks are. */
  isChosen: boolean;
  isOpen: boolean;
  onChoose: () => void;
  onSettle: () => void;
}) {
  const reviews = useCanInProject("task.review");
  const { kept } = useDecided(useProject().id);
  const mine = idsIn(kept, doubt.id).filter((id) => !kept[id]!.isOpen).length;
  const decided = mine - useSaving(doubt.id);
  const isDone = !doubt.open;
  const shows = isOpen && !isDone;
  return (
    <div className={cn("rounded-md transition-colors", shows && "bg-hover")}>
      <button
        type="button"
        aria-expanded={shows}
        aria-pressed={isChosen}
        disabled={isDone}
        onClick={onChoose}
        className={cn(
          "flex min-h-11 w-full items-center gap-3 rounded-md px-2.5 py-2 text-left",
          !shows && !isDone && "hover:bg-hover",
        )}
      >
        <Ring number={number} state={isDone ? "done" : isChosen ? "current" : "open"} />
        <span className={cn("min-w-0 flex-1 font-[560] text-small", isDone && "text-ink-3")}>
          {doubt.title}
        </span>
        <span className="num shrink-0 text-ink-3 text-small">
          {count(isDone ? doubt.tasks : doubt.open)}
        </span>
      </button>
      {shows && (
        <div className="animate-fade px-2.5 pb-2.5">
          {doubt.examples.some((item) => item.thumb_url) ? (
            <div className="grid grid-cols-4 gap-1">
              {doubt.examples.map((item) => (
                <Thumb key={item.id} item={item} className="aspect-square w-full rounded-sm" />
              ))}
            </div>
          ) : (
            <ul className="space-y-1">
              {doubt.examples.slice(0, 3).map((item) => (
                <li key={item.id} dir="auto" className="rounded-sm bg-surface px-3 py-2 text-small">
                  <span className="line-clamp-2">{item.preview}</span>
                </li>
              ))}
            </ul>
          )}
          {WHY[doubt.kind] && <p className="mt-2 text-caption text-ink-2">{WHY[doubt.kind]}</p>}
          {doubt.kind === "differ" && doubt.sides.length === 2 && <Votes sides={doubt.sides} />}
          {doubt.kind === "differ" && (doubt.times ?? 0) >= MANY && (
            <p className="mt-2 text-pretty text-caption text-ink-2">
              Confused {Math.round(doubt.times!)} times as often as by chance
            </p>
          )}
          {reviews && decided > 0 && (
            <p className="mt-2 text-caption text-ink-2">
              You have decided {count(Math.min(decided, doubt.open))} and not settled{" "}
              {decided === 1 ? "it" : "them"} yet
            </p>
          )}
          {reviews && (
            <Button variant="need" className="mt-2.5 w-full" onClick={onSettle}>
              {doubt.kind === "unusual" ? "Look at" : "Settle"} {these(doubt.open)}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

/** How the votes are spread over the two sides. */
export function Votes({ sides }: { sides: Doubt["sides"] }) {
  const [a, b] = sides;
  const share = a!.votes / Math.max(1, a!.votes + b!.votes);
  return (
    <div
      className="mt-2.5 flex items-center gap-2.5 text-caption text-ink-2"
      title={`${count(a!.votes)} to ${count(b!.votes)}`}
    >
      <Name side={a!} />
      <span aria-hidden className="flex h-1.5 min-w-10 flex-1 gap-0.5">
        <span className="rounded-full bg-need" style={{ width: `${share * 100}%` }} />
        <span className="flex-1 rounded-full bg-need/35" />
      </span>
      <Name side={b!} />
    </div>
  );
}

function Name({ side }: { side: Doubt["sides"][number] }) {
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      {side.color && <Swatch color={side.color} />}
      <span className="truncate">{side.name}</span>
    </span>
  );
}
