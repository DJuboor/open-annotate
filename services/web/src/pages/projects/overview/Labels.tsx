/** What was labeled: how many of each class, what is rare, and how questions were answered. */
import { useState } from "react";
import { Link } from "react-router";
import type { Schemas } from "@/api/client";
import { useAddress } from "@/lib/address";
import { cn } from "@/lib/cn";
import { count, percent, plural } from "@/lib/format";
import { PHONE, useMedia } from "@/lib/media";
import { otherWordFor } from "@/lib/otherWords";
import { useProject } from "@/shell/project";
import {
  Button,
  ClassName,
  Histogram,
  RankedBars,
  SearchInput,
  Segmented,
  Sheet,
  Skeleton,
  Swatch,
  Waiting,
} from "@/ui";
import { PreferredInBrief, usePreferred } from "../quality/Preferred";
import { NotCounted } from "../quality/shared";
import { items, things } from "../workflow";
import { type Answers, byCount, labeled, type Tally, tailInWords, type Used } from "./labeled";
import { colorsOf } from "./shades";
import { Tail } from "./Tail";

type Stats = Schemas["ProjectStats"];

const FIRST = 12;
/** How many times more often than the last the first is used, where a chart of all says something. */
const STEEP = 4;
/** Up to so many answers fit into one bar, and their names below it. */
const IN_A_BAR = 7;
/** Of a question that stands beside others. */
const FIRST_ANSWERS = 6;
const FIRST_QUESTIONS = 9;

export function Labels({ stats }: { stats: Stats | undefined }) {
  const project = useProject();
  const { questions = [] } = project.label_schema;
  const compares = questions.some((q) => q.type === "preference");
  // Not before something is finished: an empty report would count as the newest for a while.
  const isAsked = compares && !!stats?.progress.done;
  const { data: preferred, isLoading } = usePreferred(undefined, isAsked);
  if (!stats) return <Loading />;
  if (!stats.progress.done) return null;
  if (!stats.computed_at) return stats.refresh_error ? <NotCounted of={stats} /> : <Loading />;
  const { talk } = project.workflow;
  // Which answer stands first is random, so where they name their models, that is what counts.
  const isCounting = isLoading || (preferred && !preferred.computed_at && preferred.refreshing);
  const isNamed = (id: string) =>
    !!talk || isCounting || preferred?.questions.some((q) => q.id === id && q.models.length);
  const counted = {
    ...project.label_schema,
    questions: questions.filter((q) => q.type !== "preference" || !isNamed(q.id)),
  };
  const found = labeled(stats, counted, project.id);
  const { classes, relations, answers, numbers } = found;
  const done = items(stats.progress.done, project.modality);
  const basis = stats.sampled ? `, estimated from a random part of ${done}` : ` in ${done}`;
  const asked = answers.length + numbers.length;
  const isWritten = !classes.total && !asked && found.others.length > 0;
  // The only thing that people say about the data gets the room that classes have.
  const only = !classes.total && asked === 1 ? answers[0] : undefined;
  return (
    <>
      {(talk || compares) && <PreferredInBrief />}
      {classes.total > 0 && <Block of={classes} one="class" many="classes" basis={basis} />}
      {relations.total > 0 && (
        <Block of={relations} one="relation" many="relations" basis={basis} />
      )}
      {only && only.rows.length > IN_A_BAR ? (
        <Block of={only} title={only.question.title} one="answer" many="answers" basis={basis} />
      ) : only ? (
        <section className="mt-12">
          <h2 className={TITLE}>
            <Link to={byQuestion(only, project.id)} className="hover:underline">
              {only.question.title}
            </Link>
          </h2>
          <p className="num mt-1.5 mb-5 text-body text-ink-2">
            {plural(only.total, "answer")}
            {basis}.
          </p>
          <InOneBar of={only} isLarge />
        </section>
      ) : (
        asked > 0 && <Questions found={found} basis={basis} />
      )}
      {isWritten && <Written of={found.others} basis={basis} />}
      <Rest others={isWritten ? [] : found.others} open={found.open} />
      <Everything found={found} />
    </>
  );
}

const TITLE = "text-balance font-[640] text-title leading-8 tracking-[-0.018em]";

const BESIDE = "mt-12 grid items-start gap-x-14 gap-y-5 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]";

const byQuestion = (a: Answers, projectId: string) =>
  `/projects/${projectId}/tasks?class=${encodeURIComponent(a.question.id)}&state=done`;

/** One kind of thing with many names: how many there are, the most used ones, and the tail. */
function Block({
  of,
  title,
  one,
  many,
  basis,
}: {
  of: Tally;
  title?: string;
  one: string;
  many: string;
  basis: string;
}) {
  const { openPanel } = useAddress();
  const sorted = byCount(of.rows);
  const used = sorted.filter((r) => r.count);
  const shown = sorted.length <= FIRST ? sorted : used.slice(0, FIRST);
  const tail = sorted.length > FIRST && tailInWords(of, one, many);
  return (
    <section className={BESIDE}>
      <div className="min-w-0">
        <h2 className={TITLE}>{title ?? headingOf(of, used, one, many)}</h2>
        <p className="num mt-1.5 max-w-[52ch] text-pretty text-body text-ink-2">
          {title ? `${plural(of.total, "answer")}${basis}` : `Counted${basis}`}.{" "}
          {tail && <span className="text-ink">{tail}</span>}
        </p>
        {used.length > FIRST && used[0]!.count > STEEP * used.at(-1)!.count && (
          <Tail rows={used} many={many} className="mt-6" />
        )}
      </div>
      <div className="min-w-0">
        <Bars label={title ?? `The most used ${many}`} of={of} rows={shown} />
        {sorted.length > shown.length && (
          <Button size="sm" className="mt-3" onClick={() => openPanel({ labels: of.id })}>
            All {plural(sorted.length, one, many)}
          </Button>
        )}
      </div>
    </section>
  );
}

function headingOf(of: Tally, used: Used[], one: string, many: string): string {
  if (of.id === "classes") {
    const labels = plural(of.total, "label");
    return used.length > 1
      ? `${labels} of ${plural(used.length, one, many)}`
      : `${labels}, all ${used[0]!.name}`;
  }
  const kinds = used.length > 1 ? ` of ${count(used.length)} kinds` : "";
  return plural(of.total, one, many) + kinds;
}

function Bars({ label, of, rows }: { label: string; of: Tally | Answers; rows: Used[] }) {
  const { modality, progress } = useProject();
  const most = Math.max(...of.rows.map((r) => r.count));
  return (
    <RankedBars
      label={label}
      className="-mx-2"
      max={most}
      rows={rows.map((r) => ({
        id: r.id,
        name: r.color ? (
          <ClassName name={r.name} color={r.color} />
        ) : (
          <span title={r.name}>{r.name}</span>
        ),
        value: r.count,
        color: r.color,
        note: !r.count ? undefined : "question" in of ? (
          percent(of.isWhole ? r.count / of.total : r.tasks / Math.max(progress.done, r.tasks))
        ) : (
          <>
            in {count(r.tasks)}
            <span className="max-sm:hidden"> {things(r.tasks, modality)}</span>
          </>
        ),
        to: r.count ? r.to : undefined,
      }))}
    />
  );
}

/** Several questions beside each other, under the headings that the label schema gives them. */
function Questions({ found, basis }: { found: ReturnType<typeof labeled>; basis: string }) {
  const { id, label_schema: schema } = useProject();
  const [all, setAll] = useState(false);
  const drawn = new Set([...found.answers, ...found.numbers].map((a) => a.question.id));
  const asked = (schema.questions ?? []).filter((q) => drawn.has(q.id));
  const only = asked.length === 1 ? asked[0] : undefined;
  const isPhone = useMedia(PHONE);
  const shown = all ? asked : asked.slice(0, isPhone ? 3 : FIRST_QUESTIONS);
  const groups = [...new Set(shown.map((q) => q.group ?? ""))];
  const total =
    found.answers.reduce((sum, a) => sum + a.total, 0) +
    found.numbers.reduce((sum, n) => sum + n.spread.counts.reduce((a, b) => a + b, 0), 0);
  const Title = groups.some(Boolean) ? "h4" : "h3";
  return (
    <section className="mt-12">
      <h2 className={TITLE}>
        {only ? only.title : `${plural(total, "answer")} to ${plural(asked.length, "question")}`}
      </h2>
      <p className="num mt-1.5 text-body text-ink-2">
        {only ? plural(total, "answer") : "Counted"}
        {basis}.
      </p>
      {groups.map((group) => (
        <div key={group} className="mt-7">
          {group && !only && <h3 className="mb-4 font-[620] text-heading">{group}</h3>}
          <div
            className={cn(
              "grid gap-x-14 gap-y-9 lg:grid-cols-2",
              asked.length > 2 && "gap-x-10 xl:grid-cols-3",
            )}
          >
            {shown
              .filter((q) => (q.group ?? "") === group)
              .map((q) => (
                <div key={q.id} className="min-w-0">
                  <Title hidden={!!only} className="mb-2.5 text-pretty font-[600] text-body">
                    <Link
                      to={`/projects/${id}/tasks?class=${encodeURIComponent(q.id)}&state=done`}
                      className="hover:underline"
                    >
                      {q.title}
                    </Link>
                  </Title>
                  <Picture found={found} id={q.id} />
                </div>
              ))}
          </div>
        </div>
      ))}
      {shown.length < asked.length && (
        <Button size="sm" className="mt-7" onClick={() => setAll(true)}>
          All {count(asked.length)} questions
        </Button>
      )}
    </section>
  );
}

/** How one of several questions was answered. */
function Picture({ found, id }: { found: ReturnType<typeof labeled>; id: string }) {
  const { openPanel } = useAddress();
  const spread = found.numbers.find((n) => n.question.id === id);
  if (spread) return <Spread of={spread.spread} label={spread.question.title} />;
  const of = found.answers.find((a) => a.id === id);
  if (!of) return null;
  if (of.isWhole && of.rows.length <= IN_A_BAR) return <InOneBar of={of} />;
  const used = byCount(of.rows).filter((r) => r.count);
  return (
    <>
      <Bars label={of.question.title} of={of} rows={used.slice(0, FIRST_ANSWERS)} />
      {of.rows.length > FIRST_ANSWERS && (
        <Button size="xs" className="mt-2" onClick={() => openPanel({ labels: id })}>
          All {count(of.rows.length)} answers
        </Button>
      )}
    </>
  );
}

/** The answers to one question as parts of one bar, with their names and shares below. */
function InOneBar({ of, isLarge }: { of: Answers; isLarge?: boolean }) {
  const colors = colorsOf(of.question, of.rows);
  return (
    <>
      <div
        aria-hidden // the list below says the same
        className={cn("flex gap-0.5", isLarge ? "h-7" : "h-4")}
      >
        {of.rows.map(
          (r, i) =>
            r.count > 0 && (
              <Link
                key={r.id}
                to={r.to}
                tabIndex={-1}
                title={`${r.name}: ${percent(r.count / of.total)}`}
                className="min-w-0.5 rounded-[4px] transition-opacity hover:opacity-80"
                style={{ flex: `${r.count} 1 0`, background: colors[i] }}
              />
            ),
        )}
      </div>
      <ul className="-ml-2 mt-2 flex flex-wrap gap-x-2">
        {of.rows.map((r, i) => {
          // A comparison has up to seven answers, and those that nobody gave say little.
          if (!r.count && of.question.type === "preference") return null;
          const content = (
            <>
              <Swatch color={colors[i]!} />
              <span className="min-w-0 truncate">{r.name}</span>
              <span className="num text-ink-3">{percent(r.count / of.total)}</span>
            </>
          );
          const look = "flex h-8 max-w-full items-center gap-2 rounded-sm px-2 text-small";
          return (
            <li key={r.id} className="min-w-0">
              {r.count ? (
                <Link
                  to={r.to}
                  className={cn(look, "transition-colors hover:bg-hover pointer-coarse:h-11")}
                >
                  {content}
                </Link>
              ) : (
                <span className={cn(look, "text-ink-3 pointer-coarse:h-11")}>{content}</span>
              )}
            </li>
          );
        })}
      </ul>
    </>
  );
}

function Spread({ of, label }: { of: Schemas["NumberSpread"]; label: string }) {
  const step = (of.high - of.low) / of.counts.length;
  const short = (v: number) => String(Number(v.toFixed(2)));
  return (
    <div>
      <Histogram
        label={label}
        height={56}
        format={short}
        bins={of.counts.map((n, i) => ({
          from: of.low + i * step,
          to: of.low + (i + 1) * step,
          count: n,
        }))}
      />
      <p className="num mt-0.5 text-ink-2 text-small">
        {short(of.mean)} on average,{" "}
        {plural(
          of.counts.reduce((a, b) => a + b, 0),
          "answer",
        )}
      </p>
    </div>
  );
}

/** Where people only write, how many of the items have each text. */
function Written({ of, basis }: { of: ReturnType<typeof labeled>["others"]; basis: string }) {
  const { progress } = useProject();
  const total = of.reduce((sum, o) => sum + o.count, 0);
  return (
    <section className={BESIDE}>
      <div>
        <h2 className={TITLE}>{plural(total, "answer")}</h2>
        <p className="num mt-1.5 text-body text-ink-2">Counted{basis}.</p>
      </div>
      <RankedBars
        label="Answers to each question"
        className="-mx-2"
        max={Math.max(progress.done, ...of.map((o) => o.count))}
        rows={of.map((o) => ({ id: o.id, name: o.title, value: o.count, to: o.to }))}
      />
    </section>
  );
}

/** What has no picture: texts people wrote, and questions that nobody answered. */
function Rest({ others, open }: Pick<ReturnType<typeof labeled>, "others" | "open">) {
  if (!others.length && !open.length) return null;
  return (
    <dl className="mt-8 grid gap-x-6 gap-y-2 border-t pt-4 text-small sm:grid-cols-[auto_1fr]">
      {others.length > 0 && (
        <>
          <dt className="text-ink-3">Also answered</dt>
          <dd className="flex flex-wrap gap-x-5 gap-y-1">
            {others.map((o) => (
              <Link key={o.id} to={o.to} className="hover:underline pointer-coarse:py-2">
                {o.title} <span className="num text-ink-3">{count(o.count)}</span>
              </Link>
            ))}
          </dd>
        </>
      )}
      {open.length > 0 && (
        <>
          <dt className="text-ink-3">Never answered</dt>
          <dd className="flex flex-wrap gap-x-5 gap-y-1">
            {open.map((title) => (
              <span key={title}>{title}</span>
            ))}
          </dd>
        </>
      )}
    </dl>
  );
}

type Order = "most" | "fewest" | "name";

/** Every class or answer, found by name and in any order. */
function Everything({ found }: { found: ReturnType<typeof labeled> }) {
  const { one, closePanel } = useAddress();
  const [wanted, setWanted] = useState("");
  const [order, setOrder] = useState<Order>("most");
  const of = [found.classes, found.relations, ...found.answers].find((t) => t.id === one("labels"));
  const matches = byCount(of?.rows ?? []).flatMap((r) => {
    if (r.name.toLowerCase().includes(wanted.trim().toLowerCase())) return r;
    const other = otherWordFor(r.name, wanted);
    return other ? { ...r, name: `${r.name}, also called ${other}` } : [];
  });
  const used = matches.filter((r) => r.count);
  if (order === "fewest") used.reverse();
  if (order === "name") used.sort((a, b) => a.name.localeCompare(b.name));
  const never = matches.filter((r) => !r.count);
  const noun = of?.id === "classes" ? "class" : of?.id === "relations" ? "relation" : "answer";
  return (
    <Sheet
      open={!!of}
      onOpenChange={(open) => {
        if (open) return;
        setWanted("");
        closePanel({ labels: null });
      }}
      title={
        of &&
        ("question" in of
          ? (of as Answers).question.title
          : `All ${count(of.rows.length)} ${noun === "class" ? "classes" : "relations"}`)
      }
      className="w-[min(44rem,100vw)]"
    >
      {of && (
        <>
          <div className="mb-4 flex flex-wrap gap-2.5">
            <SearchInput
              value={wanted}
              onChange={setWanted}
              placeholder={`Find ${noun === "answer" ? "an" : "a"} ${noun}`}
              className="flex-1 max-sm:basis-full"
            />
            <Segmented<Order>
              aria-label="Order"
              value={order}
              onChange={setOrder}
              options={[
                { value: "most", label: "Most used" },
                { value: "fewest", label: "Rarest" },
                { value: "name", label: "Name" },
              ]}
            />
          </div>
          {used.length > 0 && <Bars label="Used" of={of} rows={used} />}
          {never.length > 0 && (
            <>
              <h3 className={cn("mb-3 font-[620] text-body", used.length > 0 && "mt-8")}>
                {count(never.length)} never used
              </h3>
              <ul className="flex flex-wrap gap-x-4 gap-y-1.5 text-ink-2 text-small">
                {never.map((r) => (
                  <li key={r.id} className="min-w-0">
                    {r.color ? <ClassName name={r.name} color={r.color} /> : r.name}
                  </li>
                ))}
              </ul>
            </>
          )}
          {!matches.length && (
            <p className="py-6 text-body text-ink-2">Nothing here is called “{wanted.trim()}”.</p>
          )}
        </>
      )}
    </Sheet>
  );
}

const Loading = () => (
  <Waiting>
    <div className="mt-12 grid gap-x-14 gap-y-6 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
      <div>
        <Skeleton className="h-8 w-72 max-w-full" />
        <Skeleton className="mt-3 h-5 w-56" />
      </div>
      <Skeleton className="h-72 w-full rounded-md" />
    </div>
  </Waiting>
);
