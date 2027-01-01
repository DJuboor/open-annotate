/** Whether a model may judge in place of people: for each question, on one scale from 0 to 100 %. */
import { CircleAlert, CircleCheck, CircleHelp } from "lucide-react";
import { Fragment, type ReactNode } from "react";
import { Link } from "react-router";
import { cn } from "@/lib/cn";
import { count, percent, plural } from "@/lib/format";
import { whenSame } from "@/lib/labels";
import { useProject } from "@/shell/project";
import { Section } from "@/ui";
import { workflowOf } from "../workflow";
import { atLeast, type FirstPass, ofHundred, roundUp } from "./words";

export type Judged = NonNullable<FirstPass["judged"]>["questions"][number];
type Share = NonNullable<Judged["model"]>;
type Rate = Judged["rates"][number];

/** More answers than this to one question are too many to take in. The rarest are left out. */
const MOST_RATES = 8;

export function Judge({ found }: { found: FirstPass }) {
  const project = useProject();
  const questions = found.judged?.questions.filter((q) => q.model || q.orders) ?? [];
  if (!questions.length) return null;
  const same = whenSame(project.label_schema);
  const isAlone = workflowOf(project).labels_per_item < 2 && !questions.some((q) => q.several);
  return (
    <Section title="Can this model judge for you?" className="mb-14">
      <div className="max-w-[76ch] space-y-1 text-pretty text-body text-ink-2">
        <p>
          {questions.some((q) => q.model) &&
            "Measured on what people answered without seeing what it said. "}
          A bar is the range in which the true value lies, with 95% certainty. {same}
        </p>
        {isAlone && (
          <p>
            One person answers each item here, so nobody knows how often people agree with each
            other, and what can be asked of a model.{" "}
            <Link
              to={`/projects/${project.id}/settings`}
              className="text-accent-ink underline underline-offset-3"
            >
              Have items answered by two or three people
            </Link>
          </p>
        )}
      </div>
      <div className="mt-2 divide-y divide-line">
        {questions.map((q) => (
          <Asked key={q.class_id} q={q} isAlone={isAlone} />
        ))}
      </div>
    </Section>
  );
}

const LOOKS = {
  good: { icon: CircleCheck, look: "text-good" },
  bad: { icon: CircleAlert, look: "text-warn" },
  open: { icon: CircleHelp, look: "text-ink-3" },
};

function Asked({ q, isAlone }: { q: Judged; isAlone: boolean }) {
  const verdict = q.model && !isAlone ? standsIn(q) : null;
  const shown = q.rates
    .toSorted((a, b) => Math.max(b.corrected, b.says) - Math.max(a.corrected, a.says))
    .slice(0, MOST_RATES);
  return (
    <article className="grid gap-x-14 gap-y-5 py-7 lg:grid-cols-[minmax(0,22rem)_minmax(0,1fr)]">
      <div className="space-y-3 text-pretty text-body text-ink-2">
        <h3 className="font-[620] text-heading text-ink">{q.name}</h3>
        {q.orders && (
          <Says tone={q.orders.low >= 0.9 ? "good" : q.orders.high < 0.9 ? "bad" : "open"}>
            {inBothOrders(q.orders)}
          </Says>
        )}
        {verdict && <Says tone={verdict.tone}>{verdict.text}</Says>}
      </div>
      <div className="min-w-0">
        <Scale />
        {q.orders && <Row name="Same in both orders" share={q.orders} tone="model" />}
        {q.people && <Row name="People with each other" share={q.people} tone="people" />}
        {q.model && <Row name="The model with people" share={q.model} tone="model" />}
        {shown.length > 0 && (
          <>
            <h4 className="mt-5 mb-1 flex flex-wrap items-center gap-x-4 gap-y-1 font-[600] text-small">
              <span className="mr-auto">How often the answer is</span>
              <Key mark={<Dot tone="says" />}>what it says</Key>
              <Key mark={<Dot tone="model" />}>corrected by people</Key>
            </h4>
            {shown.map((r) => (
              <Row
                key={String(r.value)}
                name={r.name}
                share={{ share: r.corrected, low: r.low, high: r.high }}
                says={r.says}
                tone="model"
              />
            ))}
          </>
        )}
        <p className="mt-3 text-pretty text-ink-2 text-small empty:hidden">{corrected(q)}</p>
      </div>
    </article>
  );
}

function Says({ tone, children }: { tone: keyof typeof LOOKS; children: ReactNode }) {
  const { icon: Icon, look } = LOOKS[tone];
  return (
    <p className="flex gap-2.5">
      <Icon className={cn("mt-0.5 size-4.5 shrink-0", look)} aria-hidden />
      <span>{children}</span>
    </p>
  );
}

const GRID =
  "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 sm:grid-cols-[11rem_minmax(0,1fr)_8.5rem]";
const TICKS = [0, 0.25, 0.5, 0.75, 1];
const at = (share: number) => `${share * 100}%`;

function Scale() {
  return (
    <div className={GRID} aria-hidden>
      <div className="num relative h-5 text-caption text-ink-3 max-sm:col-span-2 sm:col-start-2">
        {TICKS.map((t) => (
          <span
            key={t}
            className={cn("absolute", t === 1 ? "right-0" : t > 0 && "-translate-x-1/2")}
            style={t === 1 ? undefined : { left: at(t) }}
          >
            {percent(t)}
          </span>
        ))}
      </div>
    </div>
  );
}

/** A value with its range. Everything that is drawn is also written, so the drawing has no words. */
function Row({
  name,
  share,
  says,
  tone,
}: {
  name: string;
  share: Omit<Share, "items">;
  /** What the model says, before it is corrected. */
  says?: number;
  tone: "people" | "model";
}) {
  return (
    <div className={cn(GRID, "py-1 text-small")}>
      <span className="min-w-0 [overflow-wrap:anywhere]">{name}</span>
      <span className="num text-right sm:order-last sm:text-left">
        {says !== undefined && <span className="text-ink-2">{ofHundred(says)}% → </span>}
        <span className="font-[640]">{ofHundred(share.share)}%</span>{" "}
        <span className="text-ink-3">
          {atLeast(share.low)} to {upTo(share.high)}
        </span>
      </span>
      <span aria-hidden className="relative h-6 max-sm:col-span-2">
        {TICKS.map((t) => (
          <span
            key={t}
            className="absolute inset-y-0 w-px bg-line"
            style={{ left: t === 1 ? "calc(100% - 1px)" : at(t) }}
          />
        ))}
        <span
          className={cn(
            "absolute inset-y-1.5 rounded-[4px]",
            tone === "people" ? "bg-ink-3/40" : "bg-accent/35",
          )}
          style={{ left: at(share.low), width: at(share.high - share.low) }}
        />
        {says !== undefined && <Dot tone="says" left={says} />}
        <Dot tone={tone} left={share.share} />
      </span>
    </div>
  );
}

function Dot({ tone, left }: { tone: "people" | "model" | "says"; left?: number }) {
  return (
    <span
      className={cn(
        "size-3 rounded-full",
        left === undefined ? "inline-block" : "-translate-x-1/2 -translate-y-1/2 absolute top-1/2",
        tone === "says"
          ? "border-2 border-accent bg-canvas"
          : cn("outline-2 outline-canvas", tone === "people" ? "bg-ink-2" : "bg-accent"),
      )}
      style={left === undefined ? undefined : { left: at(left) }}
    />
  );
}

const Key = ({ mark, children }: { mark: ReactNode; children: ReactNode }) => (
  <span className="inline-flex items-center gap-1.5 font-normal text-ink-2">
    {mark}
    {children}
  </span>
);

/** 0.732 → 74. The upper end of a range is never rounded down. */
const upTo = (high: number): number => Math.ceil(high * 100 - 1e-9);

/** What the alternative annotator test found, or what it lacks. See judging.py. */
export function standsIn(q: Judged): { tone: keyof typeof LOOKS; text: string } {
  if (q.tested) {
    const people = plural(q.tested, "person", "people");
    return {
      tone: q.as_good * 2 >= q.tested ? "good" : "bad",
      text:
        q.as_good === q.tested
          ? `It agrees with the others as well as each of your ${people} does.`
          : q.as_good
            ? `It agrees with the others as well as ${count(q.as_good)} of your ${people} ${q.as_good === 1 ? "does" : "do"}.`
            : `It is not certain for any of your ${people} that it agrees with the others as well as they do.`,
    };
  }
  const missing =
    q.several < 50
      ? `it takes 50 items that several people answered. So far there ${q.several === 1 ? "is" : "are"} ${count(q.several)}`
      : `it takes three people who each answered 30 of the same items as others. So far there ${q.testable === 1 ? "is" : "are"} ${count(q.testable)}`;
  return { tone: "open", text: `To say whether it can stand in for a person, ${missing}.` };
}

function inBothOrders({ share }: Share): string {
  const other = 100 - ofHundred(share);
  return share === 1
    ? "It chose the same response every time it was asked again with the responses exchanged."
    : `In ${other} of 100 its answer changed when the responses changed places. Such answers count as unsure.`;
}

/** What the model's share becomes, what it is about, and what would make it more certain. */
function corrected(q: Judged): ReactNode {
  const { rates, random, more, pool } = q;
  if (!rates.length) {
    return random > 0 && random < 30
      ? `How often each answer is right can be said once people answered 30 items that were chosen at random. So far there ${random === 1 ? "is" : "are"} ${count(random)}.`
      : null;
  }
  const [only] = rates;
  const answered = `${count(random)} items chosen at random that people answered`;
  return (
    <Fragment>
      {rates.length === 1 && only
        ? `It says ${only.name.toLowerCase()} to ${ofHundred(only.says)}%. Corrected by the ${answered}: ${inWords(only)}.`
        : `Corrected by the ${answered}.`}
      {rates.length > MOST_RATES &&
        ` The ${count(rates.length - MOST_RATES)} rarest are not shown.`}
      {pool === "finished" &&
        " This is about items that people had finished before, and not about new ones."}
      {more !== null
        ? ` About ${count(roundUp(more))} more would halve ${rates.length === 1 ? "this range" : "the widest range"}.`
        : " More answers of people alone would not halve this range. The model has to answer more items as well."}
    </Fragment>
  );
}

const inWords = (r: Rate): string =>
  `${ofHundred(r.corrected)}%, between ${atLeast(r.low)} and ${upTo(r.high)}%`;
