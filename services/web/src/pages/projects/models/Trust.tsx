/** How far a model can be trusted, and letting it finish what it is sure enough of. */
import { CircleAlert, CircleCheck, CircleHelp } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { api, refresh } from "@/api/client";
import { useAddress } from "@/lib/address";
import { cn } from "@/lib/cn";
import { count, plural } from "@/lib/format";
import { useProject } from "@/shell/project";
import { Button, confirm, Field, Info, Segmented, Select, toastError } from "@/ui";
import { items, things } from "../workflow";
import { Comparing } from "./Comparing";
import { Curve } from "./Curve";
import { Examples } from "./Examples";
import { KEPT, REFRESH, useKept, useRest } from "./rest";
import { Stand } from "./Stand";
import { Price, type ProjectModels } from "./Trial";
import {
  atLeast,
  type FirstPass,
  GOALS,
  isFalling,
  type Outcome,
  ofHundred,
  outcome,
  type Point,
  reaches,
  roundUp,
  startAt,
  wrong,
} from "./words";

interface Props {
  found: FirstPass;
  goal: number;
  /** The connection the suggestions came from, if it still exists. */
  model?: ProjectModels["models"][number];
  isBusy: boolean;
}

export function Trust({ found, goal, model, isBusy }: Props) {
  const project = useProject();
  const { set } = useAddress();
  const kept = useKept();
  const [at, move] = useHandle(found);
  const p = found.points[at]!;
  const isEarly = found.compared < found.needed;
  const isEnough = reaches(found, p, goal);
  // What people checked since then counts for more than what was measured before.
  const isFallen = isFalling(found.check);
  const isTrusted = isEnough && !isFallen;
  const then = outcome(found, p, kept);
  const { expected, most } = wrong(then.finishes, p);
  const some = (n: number) => items(n, project.modality);
  const right = `${ofHundred(p.agreed / p.compared)}%`;
  const isOver = then.finishes === 0 && found.finished > 0;
  const people = found.judged?.whole.people;
  const curve = (
    <Curve points={found.points} goal={goal} people={people?.share} at={at} onMove={move} />
  );

  if (isEarly) {
    return (
      <>
        <Stand
          before="Compared with people"
          number={count(found.compared)}
          after={`of ${some(found.needed)} needed`}
          aside={curve}
          action={<Comparing {...{ found, model, isBusy }} isMain />}
        >
          <p className="text-pretty text-body text-ink-2">
            Same answer in {count(found.points.at(-1)!.agreed)} of{" "}
            {count(found.points.at(-1)!.compared)}, too few to say
          </p>
        </Stand>
        <Examples found={found} threshold={p.threshold} />
      </>
    );
  }
  return (
    <>
      <Stand
        before={
          isOver ? "Left for people" : then.isEstimate ? "Would finish about" : "Would finish"
        }
        number={count(isOver ? then.open : then.finishes)}
        after={
          isOver ? (
            things(then.open, project.modality)
          ) : (
            <>
              of {some(then.open)} left, about {right} right
            </>
          )
        }
        aside={curve}
        action={
          model?.needs_people ? (
            <p className="text-body text-ink-2">
              {model.needs_people}{" "}
              <Info>It cannot finish items by itself, but people can start from its answers.</Info>
            </p>
          ) : isEnough || found.best ? (
            found.unanswered > 0 && model ? (
              <Rest found={found} model={model} isMain={isTrusted} isBusy={isBusy} />
            ) : (
              <Finish
                {...{ found, goal, isBusy, isTrusted, kept }}
                point={p}
                finishes={then.finishes}
              />
            )
          ) : undefined
        }
      >
        <Verdict
          tone={isTrusted ? "good" : isEnough || p.compared >= found.needed ? "warn" : "unsure"}
        >
          {p.compared < found.needed
            ? `${count(p.compared)} of ${found.needed} compared at this setting`
            : isTrusted
              ? `Surely at least ${atLeast(p.low)}% right, from ${count(p.compared)} compared`
              : isEnough
                ? `It reached ${ofHundred(goal)}% before, and no longer does`
                : `Only ${atLeast(p.low)}% is certain, from ${count(p.compared)} compared`}
        </Verdict>
        <Field label="Goal" hint="At least this much must be right.">
          <Segmented
            aria-label="Goal"
            className="self-start"
            value={String(goal)}
            onChange={(v) => set({ goal: v === "0.95" ? null : v, sure: null })}
            options={GOALS.map((g) => ({ value: String(g), label: `${g * 100}%` }))}
          />
        </Field>
        {at !== startAt(found) && (
          <Button size="sm" variant="ghost" className="-ml-3" onClick={() => move(null)}>
            Best setting
          </Button>
        )}
        {!found.best && (
          <>
            <p className="text-pretty text-body">
              {found.more === null
                ? people && people.high < goal
                  ? `No setting reaches ${ofHundred(goal)}%. People agree with each other in only ${ofHundred(people.share)}%, so make the instructions clearer.`
                  : `No setting reaches ${ofHundred(goal)}%. Choose a lower goal, or make the instructions clearer.`
                : `About ${count(roundUp(found.more))} more to compare for ${ofHundred(goal)}%`}
            </p>
            <div>
              <Comparing {...{ found, model, isBusy }} isMain={found.more !== null} isBrief />
            </div>
            {!isEnough && !model?.needs_people && found.unanswered === 0 && (
              <Finish
                {...{ found, goal, isBusy, kept }}
                isTrusted={false}
                point={p}
                finishes={then.finishes}
              />
            )}
            {!isEnough && !model?.needs_people && found.unanswered > 0 && model && (
              <Rest found={found} model={model} isMain={false} isBusy={isBusy} />
            )}
          </>
        )}
      </Stand>
      {then.open > 0 && !model?.needs_people && (
        <Split then={then} expected={expected} most={most} kept={kept} />
      )}
      <Examples found={found} threshold={p.threshold} />
    </>
  );
}

/** Where the handle is. The address follows it when it rests, because browsers limit how often it may change. */
function useHandle(found: FirstPass): [number, (at: number | null) => void] {
  const { one, set } = useAddress();
  const { points } = found;
  const [moved, setMoved] = useState<number | null>(null);
  const wanted = Number(one("sure"));
  const closest = (threshold: number) =>
    points.reduce(
      (best, p, i) =>
        Math.abs(p.threshold - threshold) < Math.abs(points[best]!.threshold - threshold)
          ? i
          : best,
      0,
    );
  useEffect(() => {
    if (moved === null) return;
    const timer = setTimeout(() => {
      set({ sure: String(moved) });
      setMoved(null);
    }, 250);
    return () => clearTimeout(timer);
  }, [moved, set]);
  const threshold = moved ?? wanted;
  return [
    threshold ? closest(threshold) : startAt(found),
    (at) => {
      if (at === null) {
        setMoved(null);
        set({ sure: null });
      } else setMoved(points[at]!.threshold);
    },
  ];
}

const VERDICTS = {
  good: { icon: CircleCheck, look: "text-good" },
  warn: { icon: CircleAlert, look: "text-warn" },
  unsure: { icon: CircleHelp, look: "text-ink-3" },
};

function Verdict({ tone, children }: { tone: keyof typeof VERDICTS; children: ReactNode }) {
  const { icon: Icon, look } = VERDICTS[tone];
  return (
    <p className="flex gap-2.5 text-pretty text-body text-ink-2">
      <Icon className={cn("mt-0.5 size-4.5 shrink-0", look)} aria-hidden />
      {children}
    </p>
  );
}

/** What happens to everything that is left, as one bar. */
function Split({
  then,
  expected,
  most,
  kept,
}: {
  then: Outcome;
  expected: number;
  most: number;
  kept: number;
}) {
  const { set } = useAddress();
  const parts = [
    { name: "finished", items: then.finishes, look: "bg-accent" },
    { name: "to check", items: then.checked, look: "bg-accent/40" },
    { name: "for people", items: then.left, look: "bg-line-2" },
  ];
  return (
    <section aria-label={`What happens to the ${count(then.open)} that are left`} className="mt-12">
      <div aria-hidden className="flex h-4 gap-1">
        {parts.map((p) => (
          <span
            key={p.name}
            className={cn("rounded-[5px]", p.look, !p.items && "hidden")}
            style={{ flex: `${p.items} 1 0.25rem` }}
          />
        ))}
      </div>
      <dl className="mt-4 grid gap-x-10 gap-y-4 sm:grid-cols-3">
        {parts.map((p, i) => (
          <div key={p.name} className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
            <dt className="order-2 flex items-center gap-2 text-body text-ink-2">{p.name}</dt>
            <dd className="num flex items-baseline gap-2 font-[640] text-heading">
              <span aria-hidden className={cn("size-2.5 rounded-[4px]", p.look)} />
              {then.isEstimate && "about "}
              {count(p.items)}
            </dd>
            <dd className="num order-3 basis-full text-ink-3 text-small">
              {i === 0 &&
                then.finishes > 0 &&
                `About ${count(expected)} wrong, at most ${count(most)}`}
              {i === 1 && (
                <span className="inline-flex flex-wrap items-center gap-2">
                  Keep
                  <Select
                    size="sm"
                    aria-label="People keep checking"
                    className="w-20"
                    value={String(kept)}
                    onChange={(v) => set({ keep: v })}
                    options={KEPT.map((s) => ({ value: String(s), label: `${s}%` }))}
                  />
                  <Info>People answer these without seeing what it said, as a check.</Info>
                </span>
              )}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

function Rest({
  found,
  model,
  isMain,
  isBusy,
}: {
  found: FirstPass;
  model: ProjectModels["models"][number];
  isMain: boolean;
  isBusy: boolean;
}) {
  const project = useProject();
  const run = useRest(model.id);
  return (
    <div>
      <Button
        size={isMain ? "lg" : "md"}
        variant={isMain ? "primary" : "secondary"}
        loading={run.isPending}
        disabled={isBusy}
        onClick={run.start}
      >
        Answer the other {items(found.unanswered, project.modality)}
      </Button>
      <p className="mt-2.5 text-pretty text-ink-3 text-small max-md:hidden">
        <Price model={model} items={found.unanswered} />
      </p>
    </div>
  );
}

function Finish({
  found,
  goal,
  point,
  finishes,
  kept,
  isTrusted,
  isBusy,
}: {
  found: FirstPass;
  goal: number;
  point: Point;
  finishes: number;
  kept: number;
  isTrusted: boolean;
  isBusy: boolean;
}) {
  const project = useProject();
  const accept = api.useMutation("post", "/projects/{project_id}/suggestions/accept", {
    onSuccess: () => refresh(...REFRESH),
    onError: toastError,
  });
  if (finishes === 0) {
    const checked = point.open;
    return (
      <p className="text-pretty text-body text-ink-2">
        {found.open === 0
          ? "All its answers are done or in review"
          : checked > 0
            ? `${count(checked)} left for people to check`
            : "None left that it is this sure of"}
      </p>
    );
  }
  const finish = async () => {
    const most = wrong(finishes, point).most;
    const yes =
      isTrusted ||
      (await confirm({
        title: "Finish below your goal?",
        body: isFalling(found.check)
          ? "People agree with its work less often than you asked for. You can take it back later."
          : `Only ${atLeast(point.low)}% is certain, so up to ${count(most)} of these ${count(finishes)} items may be wrong. You can take it back later.`,
        action: `Finish ${plural(finishes, "item")}`,
      }));
    if (!yes) return;
    accept.mutate({
      params: { path: { project_id: project.id } },
      body: { origin: found.origin, min_confidence: point.threshold, blind_percent: kept, goal },
    });
  };
  return (
    <Button
      size={isTrusted ? "lg" : "md"}
      variant={isTrusted ? "primary" : "secondary"}
      loading={accept.isPending}
      disabled={isBusy}
      onClick={finish}
    >
      Finish {items(finishes, project.modality)}
    </Button>
  );
}
