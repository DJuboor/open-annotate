/** How much of an agreement is more than luck, and where the numbers surely lie. */
import type { ReactNode } from "react";
import type { Schemas } from "@/api/client";
import { cn } from "@/lib/cn";
import { count, percent, plural } from "@/lib/format";
import { useProject } from "@/shell/project";
import { Info, Interval, Section } from "@/ui";
import { isFor, MEASURES } from "./measures";
import {
  beyondChance,
  byChance,
  commonScale,
  ENOUGH,
  howComputed,
  isRough,
  rareIn,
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

/** What stands under the large number: what of it is luck, and where it is another one. */
export function BeyondChance({ data }: { data: Quality }) {
  const { workflow } = useProject();
  const { beyond_chance: all, suggestions } = data;
  if (!all?.coefficient) return null;
  const each = Math.max(workflow.labels_per_item ?? 2, 2);
  const used = data.classes.filter((c) => c.agreement !== null);
  const rare = used.length === 1 ? used[0]!.rare : null;
  const isPart = all.agreement != null && percent(all.agreement) !== percent(data.agreement);
  const more =
    isRough(all) &&
    all.more_items != null &&
    `About ${plural(all.more_items, "more task", "more tasks")} by ${
      PEOPLE[each] ?? `${each} people`
    } would make it sure.`;
  return (
    <ul className="mt-3 space-y-1 text-body text-ink-2">
      <li>
        <Said of={all} />{" "}
        <Info>
          How much of it is more than luck, and in brackets where that surely lies. {byChance(all)}{" "}
          {more}
        </Info>
      </li>
      {isPart && (
        <li>
          <Share of={all.agreement} /> on {plural(all.item_count, "task")} with labels
        </li>
      )}
      {rare && (
        <li>
          <Share of={rare.agreement} /> on {plural(rare.item_count, "task")} with {rareIn(rare)}{" "}
          <Info>How often a second person says so too, when one does.</Info>
        </li>
      )}
      {suggestions &&
        (suggestions.agreement === null ? (
          <li>
            All from suggestions{" "}
            <Info>
              Somebody started each of these tasks from what a model suggested, so nobody can say
              how much people agree by themselves.
            </Info>
          </li>
        ) : (
          <li>
            <Share of={suggestions.agreement} /> on {plural(suggestions.item_count, "task")} without
            suggestions{" "}
            <Info>
              On the other {count(data.suggested_items)} somebody started from what a model
              suggested, and people tend to agree with what is there.
              {suggestions.beyond_chance.value != null && (
                <>
                  {" "}
                  Without: <Said of={suggestions.beyond_chance} />.
                </>
              )}
            </Info>
          </li>
        ))}
    </ul>
  );
}

const Share = ({ of }: { of: number | null | undefined }) => (
  <strong className="num font-[620] text-ink">{percent(of)}</strong>
);

/** A number beyond chance with its range. */
function Said({ of }: { of: Shown }) {
  if (of.value == null)
    return of.item_count === 1 ? "Only one task" : "Everybody always said the same";
  const isFew =
    of.low == null || of.high == null || isRough(of) || (of.item_count ?? ENOUGH) < ENOUGH;
  return (
    <>
      <strong className="num font-[620] text-ink">{beyondChance(of.value)}</strong> beyond chance
      {of.low != null && of.high != null && (
        <span className="num">
          {" "}
          ({beyondChance(of.low)} to {beyondChance(of.high)})
        </span>
      )}
      {isFew && ", too few tasks"}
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
    ["Alpha of presence", c.presence],
  ];
  const known = numbers.filter(([, n]) => n);
  return (
    <div className="mb-5 space-y-2 text-body text-ink-2">
      {c.coefficient && (
        <p>
          <Said of={{ ...c, value: c.alpha }} /> <Info>{byChance(c)}</Info>
        </p>
      )}
      {c.rare && <p>{rareSays(c)}</p>}
      {own.map((m) => (
        <p key={m.measure}>
          {MEASURES[m.measure]!.says(m.value)}{" "}
          {m.low != null && m.high != null && (
            <span className="num text-ink-3">
              ({percent(m.low)} to {percent(m.high)})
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
      title="Usual measures"
      about="What papers report about this kind of data. The band shows where each one surely lies."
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
                <span className="font-[560]">{about.title}</span> <Info>{about.says(m.value)}</Info>{" "}
                <span className="text-ink-3 text-small">{about.paper}</span>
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
