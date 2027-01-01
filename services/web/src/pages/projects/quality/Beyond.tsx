/** How much of an agreement is more than luck, and where the numbers surely lie. */
import type { ReactNode } from "react";
import type { Schemas } from "@/api/client";
import { cn } from "@/lib/cn";
import { count, percent, plural } from "@/lib/format";
import { useProject } from "@/shell/project";
import { Interval, Section } from "@/ui";
import { isFor, MEASURES } from "./measures";
import {
  beyondChance,
  byChance,
  commonScale,
  ENOUGH,
  howComputed,
  isRough,
  rareSays,
} from "./words";

type Quality = Schemas["Quality"];
type Class = Schemas["ClassAgreement"];
/** A number with its range, where both ends are null when it is from one or two tasks. */
interface Shown {
  value?: number | null;
  low?: number | null;
  high?: number | null;
  item_count?: number;
}

/** Who labels a task, for what more of them would take. */
const PEOPLE = ["", "one person", "two people", "three people", "four people", "five people"];

/** What stands under the large number: what of it is luck, and how sure it is. */
export function BeyondChance({ data }: { data: Quality }) {
  const { workflow } = useProject();
  const { beyond_chance: all, suggestions } = data;
  if (!all?.coefficient) return null;
  const each = workflow.labels_per_item ?? 2;
  const used = data.classes.filter((c) => c.agreement !== null);
  const only = used.length === 1 ? used[0]! : undefined;
  const isPart = all.agreement != null && percent(all.agreement) !== percent(data.agreement);
  return (
    <div className="mt-4 space-y-2.5 text-body text-ink-2">
      {isPart && (
        <p>
          On the {plural(all.item_count, "task")} where somebody marked something, it is{" "}
          <span className="num text-ink">{percent(all.agreement)}</span>.
        </p>
      )}
      <p>
        <Said of={all} /> {byChance(all)}{" "}
        {isRough(all) &&
          all.more_items != null &&
          `About ${plural(all.more_items, "more task", "more tasks")} labeled by ${
            PEOPLE[Math.max(each, 2)] ?? `${each} people`
          } would settle it to within 0.10.`}
      </p>
      {only?.rare && <p>{rareSays(only)}</p>}
      {suggestions && (
        <p>
          {suggestions.agreement === null ? (
            "On all of these tasks somebody started from suggestions of a model, so nobody can say how much people agree by themselves."
          ) : (
            <>
              On {count(data.suggested_items)} of these tasks somebody started from suggestions of a
              model. On the{" "}
              {suggestions.item_count === 1
                ? "other one"
                : `other ${count(suggestions.item_count)}`}
              , people agree <span className="num text-ink">{percent(suggestions.agreement)}</span>.
              {suggestions.beyond_chance.value != null && (
                <>
                  {" "}
                  That is <Said of={suggestions.beyond_chance} />
                </>
              )}
            </>
          )}
        </p>
      )}
    </div>
  );
}

/** A number beyond chance with its range, as a sentence. */
function Said({ of }: { of: Shown }) {
  if (of.value == null && of.item_count === 1)
    return "One task is too few to tell agreement from luck.";
  if (of.value == null)
    return "Everybody always said the same, so nobody can say what of it is luck.";
  const number = <strong className="num font-[620] text-ink">{beyondChance(of.value)}</strong>;
  if (of.low == null || of.high == null)
    return <>{number} beyond chance, from so few tasks that it says little.</>;
  const range = (
    <span className="num">
      {beyondChance(of.low)} and {beyondChance(of.high)}
    </span>
  );
  if (of.item_count != null && of.item_count < ENOUGH)
    return (
      <>
        {number} beyond chance, perhaps between {range}: {of.item_count} tasks are too few to say.
      </>
    );
  if (isRough(of))
    return (
      <>
        {number} beyond chance, but it may lie anywhere between {range}: too few tasks to say.
      </>
    );
  return (
    <>
      {number} beyond chance, surely between {range}.
    </>
  );
}

/** A number with its range, drawn on a scale that it shares with the rows around it. */
export function Ranged({
  value,
  low,
  high,
  domain,
  text,
  className,
}: {
  domain: readonly [number, number];
  text: string;
  className?: string;
} & Shown) {
  return (
    <span className={cn("flex w-full min-w-0 items-center gap-3", className)}>
      {value == null ? <span className="flex-1" /> : <Interval {...{ value, low, high, domain }} />}
      <span className="num w-10 shrink-0 text-right">{text}</span>
    </span>
  );
}

/** All numbers about one class or question, and how they are computed. */
export function AboutClass({ of: c, measures }: { of: Class; measures: Quality["measures"] }) {
  const own = useReported(measures).filter((m) => m.class_id === c.class_id);
  const numbers: [string, Shown | null | undefined][] = [
    [c.gwet ? `Gwet's ${c.gwet.name}` : "", c.gwet],
    ["ICC(A,1)", c.icc],
    ["Alpha of whether a task has one", c.presence],
  ];
  const known = numbers.filter(([, n]) => n);
  return (
    <div className="mb-5 space-y-2 text-body text-ink-2">
      {c.coefficient && (
        <p>
          <Said of={{ ...c, value: c.alpha }} /> {byChance(c)}
        </p>
      )}
      {c.rare && <p>{rareSays(c)}</p>}
      {own.map((m) => (
        <p key={m.measure}>
          {MEASURES[m.measure]!.says(m.value)}{" "}
          {m.low != null && m.high != null && (
            <span className="num text-ink-3">
              Surely between {percent(m.low)} and {percent(m.high)}.
            </span>
          )}
        </p>
      ))}
      {c.coefficient && (
        <dl className="grid gap-x-6 gap-y-1 border-t pt-3 text-small sm:grid-cols-[auto_1fr]">
          <dt className="text-ink-3">Computed as</dt>
          <dd>{howComputed(c)}</dd>
          {known.map(([name, n]) => (
            <Fact key={name} name={name}>
              <span className="num">{beyondChance(n?.value)}</span>
              <Between of={n ?? {}} format={beyondChance} />
            </Fact>
          ))}
        </dl>
      )}
    </div>
  );
}

const Fact = ({ name, children }: { name: string; children: ReactNode }) => (
  <>
    <dt className="text-ink-3">{name}</dt>
    <dd>{children}</dd>
  </>
);

function Between({ of, format }: { of: Shown; format: (value: number) => string }) {
  if (of.low == null || of.high == null) return null;
  return (
    <span className="num">
      , between {format(of.low)} and {format(of.high)}
    </span>
  );
}

/** The measures that papers about this kind of data have, the most usual ones first. */
function useReported(measures: Quality["measures"]): Quality["measures"] {
  const { modality } = useProject();
  const order = Object.keys(MEASURES);
  return measures
    .filter((m) => order.includes(m.measure) && isFor(m.measure, modality))
    .toSorted((a, b) => order.indexOf(a.measure) - order.indexOf(b.measure));
}

/** What papers about the kinds of labels of this project report. Each class has its own in a sheet. */
export function Reported({ measures }: { measures: Quality["measures"] }) {
  const rows = useReported(measures).filter((m) => m.class_id === null);
  if (!rows.length) return null;
  return (
    <Section
      title="What papers report"
      description="The usual measures for this kind of data. The band shows where each one surely lies."
    >
      <ul className="divide-y divide-line border-y">
        {rows.map((m) => {
          const about = MEASURES[m.measure]!;
          return (
            <li
              key={m.measure}
              className="grid items-center gap-x-8 gap-y-1 py-2.5 sm:grid-cols-[minmax(0,1fr)_minmax(0,16rem)]"
            >
              <p className="min-w-0 text-body">
                <span className="font-[560]">{about.title}</span>{" "}
                <span className="text-ink-3 text-small">{about.paper}</span>
                <span className="block text-ink-2 text-small">{about.says(m.value)}</span>
              </p>
              <Ranged {...m} domain={[0, 1]} text={percent(m.value)} />
            </li>
          );
        })}
      </ul>
    </Section>
  );
}

/** How two people agree about each class and question, in the sheet about them. */
export function PairClasses({ rows, classes }: { rows: Schemas["PairClass"][]; classes: Class[] }) {
  const names = new Map(classes.map((c) => [c.class_id, c.name]));
  const domain = commonScale(rows.map((r) => r.low ?? r.kappa));
  if (!rows.length) return null;
  return (
    <div className="mt-5 mb-6">
      <p className="grid grid-cols-[1fr_3rem_9rem] gap-x-4 border-b pb-1.5 text-caption text-ink-3">
        <span>Class or question</span>
        <span className="text-right">Same</span>
        <span className="text-right">Beyond chance</span>
      </p>
      <ul className="divide-y divide-line text-small">
        {rows.map((r) => (
          <li
            key={r.class_id}
            className="grid min-h-9 grid-cols-[1fr_3rem_9rem] items-center gap-x-4"
          >
            <span className="min-w-0 truncate" title={names.get(r.class_id)}>
              {names.get(r.class_id)}
            </span>
            <span className="num text-right">{percent(r.agreement)}</span>
            <Ranged {...r} value={r.kappa} domain={domain} text={beyondChance(r.kappa)} />
          </li>
        ))}
      </ul>
    </div>
  );
}

export { Said as BeyondSaid };
