/** How far a model can be trusted, and letting it finish what it is sure enough of. */
import { CircleAlert, CircleCheck, CircleHelp } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { api, refresh } from "@/api/client";
import { useAddress } from "@/lib/address";
import { cn } from "@/lib/cn";
import { count, plural } from "@/lib/format";
import { useProject } from "@/shell/project";
import { Button, confirm, Field, Segmented, Select, toastError } from "@/ui";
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
          after={`of the ${count(found.needed)} ${things(found.needed, project.modality)} it takes to trust it`}
          aside={curve}
          action={<Comparing {...{ found, model, isBusy }} isMain />}
        >
          <p className="text-pretty text-body text-ink-2">
            So far people gave the same answer to {count(found.points.at(-1)!.agreed)} of{" "}
            {count(found.points.at(-1)!.compared)}. With so few, chance plays a large part.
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
            <>
              {things(then.open, project.modality)}. There is nothing more to finish at this setting
            </>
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
              It cannot finish items by itself. {model.needs_people}. It can answer for people, who
              then only correct it.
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
            ? `Only ${plural(p.compared, "item")} this sure ${p.compared === 1 ? "was" : "were"} compared. At least ${found.needed} are needed`
            : isTrusted
              ? `Surely at least ${atLeast(p.low)}% right, measured on ${count(p.compared)} that people answered on their own`
              : isEnough
                ? `This reached ${ofHundred(goal)}%, but what people checked since then says that it no longer does`
                : `Only ${atLeast(p.low)}% is certain, measured on ${count(p.compared)} that people answered on their own`}
        </Verdict>
        <Field label="At least this much must be right">
          <Segmented
            aria-label="People should agree with at least"
            className="self-start"
            value={String(goal)}
            onChange={(v) => set({ goal: v === "0.95" ? null : v, sure: null })}
            options={GOALS.map((g) => ({ value: String(g), label: `${g * 100}%` }))}
          />
        </Field>
        {at !== startAt(found) && (
          <Button size="sm" variant="ghost" className="-ml-3" onClick={() => move(null)}>
            {found.best ? "Back to the most work at this goal" : "Back to the closest to this goal"}
          </Button>
        )}
        {!found.best && (
          <>
            <p className="text-pretty text-body">
              {found.more === null
                ? people && people.high < goal
                  ? `At no setting do people agree with it in ${ofHundred(goal)} of 100. One reason is that they agree with each other in only ${ofHundred(people.share)}. Make the instructions clearer until people agree more, or choose a lower goal.`
                  : `At no setting do people agree with ${ofHundred(goal)} of 100. Choose a lower goal, make the instructions clearer, or use the model to help people.`
                : `If people go on to agree this often, comparing about ${count(roundUp(found.more))} more is enough for ${ofHundred(goal)}%.`}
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
      {children}.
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
    { name: "finished without a person", items: then.finishes, look: "bg-accent" },
    { name: "kept for people to check", items: then.checked, look: "bg-accent/40" },
    { name: "left to people, least sure first", items: then.left, look: "bg-line-2" },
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
                `About ${count(expected)} of them wrong, at most ${count(most)}. You can take them back`}
              {i === 1 && (
                <span className="inline-flex flex-wrap items-center gap-2">
                  They do not see what it said. Keep
                  <Select
                    size="sm"
                    aria-label="People keep checking"
                    className="w-20"
                    value={String(kept)}
                    onChange={(v) => set({ keep: v })}
                    options={KEPT.map((s) => ({ value: String(s), label: `${s}%` }))}
                  />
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
        Let it answer the other {items(found.unanswered, project.modality)}
      </Button>
      <p className="mt-2.5 text-pretty text-ink-3 text-small max-md:hidden">
        This finishes nothing yet. <Price model={model} items={found.unanswered} />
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
          ? "Everything that it answered is done or being reviewed."
          : checked > 0
            ? `The ${plural(checked, "open item")} it is this sure of ${checked === 1 ? "is" : "are"} kept for people to check.`
            : `It is not this sure of any of the ${plural(found.open, "open item")}. People get them, the least certain first.`}
      </p>
    );
  }
  const finish = async () => {
    const most = wrong(finishes, point).most;
    const yes =
      isTrusted ||
      (await confirm({
        title: "Finish them without reaching your goal?",
        body: isFalling(found.check)
          ? "People who checked its work since it began to finish items agree less often than you asked for. You can take it back later."
          : `You asked for ${ofHundred(goal)}%. All that is certain is ${atLeast(point.low)}%, so up to ${count(most)} of these ${count(finishes)} items may get an answer that people would not give. You can take it back later.`,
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
