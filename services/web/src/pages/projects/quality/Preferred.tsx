/** Which model people prefer: how often, by how much, and how sure that is. */
import { Link } from "react-router";
import { api, type Schemas } from "@/api/client";
import { useAddress } from "@/lib/address";
import { cn } from "@/lib/cn";
import { count, listed, percent, plural } from "@/lib/format";
import { comparedInWords, comparisons } from "@/lib/labels";
import { useCanInProject, useProject } from "@/shell/project";
import {
  ButtonLink,
  type Column,
  DataTable,
  Empty,
  LoadError,
  Section,
  Select,
  Skeleton,
  Tooltip,
} from "@/ui";
import { Answer, Counted, NamedLink, NotCounted, Rows, whileCounting } from "./shared";

type Model = Schemas["PreferredModel"];
type Over = Schemas["PreferenceOver"];
type Asked = Schemas["PreferredBy"];
type Group = Schemas["PreferredIn"];
type Strength = Schemas["ModelStrength"];

/** Who still judges the answers must not know the models. */
const useMaySee = () => {
  const reads = useCanInProject("analytics.read");
  const judges = useCanInProject("task.review");
  const manages = useCanInProject("project.manage");
  return reads && (manages || !judges);
};

/** Which models people prefer, with `by` also in each group. See the splits in the answer. */
export function usePreferred(by?: string, isAsked = true) {
  const { id } = useProject();
  const enabled = useMaySee() && isAsked;
  return api.useQuery(
    "get",
    "/projects/{project_id}/preferred-models",
    { params: { path: { project_id: id }, query: by ? { by } : {} } },
    { ...whileCounting, enabled },
  );
}

/** Those of which nobody can say yet that the first one is better: their ranges overlap. */
const alikeWith = ([best, ...others]: Model[]): Model[] =>
  others.filter((m) => m.compared_in === best!.compared_in && m.strength.high > best!.strength.low);

const between = ({ low, high }: Pick<Strength, "low" | "high">) =>
  `between ${percent(low)} and ${percent(high)}`;

/** The result in a few words and one picture, for the overview. */
export function PreferredInBrief() {
  const { id } = useProject();
  const { data } = usePreferred();
  const compared = data?.questions.filter((q) => q.models.length) ?? [];
  const asked = compared[0];
  if (!asked) return null;
  const [best, other] = asked.models as [Model, Model];
  const alike = alikeWith(asked.models);
  const isPair = asked.models.length === 2;
  return (
    <section className="mt-12">
      <h2 className="text-balance font-[640] text-title leading-8 tracking-[-0.018em]">
        <Link to={`/projects/${id}/quality/preferred`} className="hover:underline">
          {!alike.length
            ? `People prefer ${best.model}`
            : isPair
              ? `${best.model} and ${other.model} cannot be told apart yet`
              : `${best.model} comes first, but cannot be told apart from ${namesOf(alike)} yet`}
        </Link>
      </h2>
      <p className="mt-1.5 mb-6 text-body text-ink-2">
        {isPair
          ? `${best.model} was better in ${count(best.preferred)} of ${plural(best.compared, "comparison")}, ${giveOrTake(best)}.`
          : `${best.model} would be preferred to an average one of the others ${percent(best.strength.share)} of the time, ${between(best.strength)}.`}
        {compared.length > 1 && (
          <>
            {" "}
            This is about “{asked.title}”.{" "}
            <Link
              to={`/projects/${id}/quality/preferred`}
              className="text-accent-ink hover:underline"
            >
              See the other {count(compared.length - 1)}
            </Link>
          </>
        )}
      </p>
      {isPair ? (
        <HowMuch question={asked} model={best.model} over={best.against[0]!} isLarge />
      ) : (
        <Order models={asked.models} />
      )}
    </section>
  );
}

const MOST_NAMES = 3;
const namesOf = (models: Model[]) =>
  models.length > MOST_NAMES ? `${count(models.length)} others` : namesIn(models);

export default function Preferred() {
  const { one, set } = useAddress();
  const { data, error, refetch } = usePreferred();
  if (!useMaySee())
    return (
      <Empty title="You judge the answers here">
        So you cannot see which model wrote them. A manager of the project can.
      </Empty>
    );
  if (error && !data) return <LoadError error={error} retry={refetch} />;
  if (!data) return <Rows />;
  if (!data.computed_at) return <NotCounted of={data} />;
  const compared = data.questions.filter((q) => q.models.length);
  const asked = compared.find((q) => q.id === one("question")) ?? compared[0];
  if (!asked)
    return (
      <>
        <Nothing by={data.questions[0]?.by_models ?? []} />
        <NotYet of={data} />
      </>
    );
  return (
    <>
      {compared.length > 1 && (
        <Select
          aria-label="Question"
          className="mb-8 w-full max-w-sm"
          value={asked.id}
          onChange={(question) => set({ question })}
          options={compared.map((q) => ({ value: q.id, label: q.title }))}
        />
      )}
      <Head asked={asked} counted={<Counted of={data} />} waiting={<NotYet of={data} />} />
      {data.splits.length > 0 && <InGroups asked={asked} splits={data.splits} />}
      {asked.models.length > 2 && <EachOther asked={asked} />}
      <Lost asked={asked} />
    </>
  );
}

/** What there is before anything was compared, and what leads there. */
function Nothing({ by }: { by: Asked["by_models"] }) {
  const { id, workflow } = useProject();
  const { talk } = workflow;
  if (talk?.answers === 1)
    return (
      <Empty title="One model answers here, so there is nothing to compare">
        How people rated it is on the overview. A project in which two models answer shows which of
        them people prefer.
      </Empty>
    );
  if (by.length)
    return (
      <Empty title="No person has compared these models yet">
        {answeredByModels(by)} A model that judges has preferences of its own, so this page counts
        only what people said.
      </Empty>
    );
  return (
    <Empty
      title="No comparison is finished yet"
      action={talk && <ButtonLink to={`/projects/${id}/label`}>Talk with the models</ButtonLink>}
    >
      {talk
        ? "When a conversation is done, this page shows which model people prefer and how sure that is."
        : "This page counts finished comparisons of responses that name their model. Put the name of the model into the field “model” of every response."}
    </Empty>
  );
}

/** How sure the share is: half the width of its range, or more where the range is not even. */
const giveOrTake = (m: Pick<Model, "preferred" | "compared" | "low" | "high">) => {
  const share = m.preferred / m.compared;
  const points = Math.max(1, Math.round(Math.max(m.high - share, share - m.low) * 100));
  return `give or take ${plural(points, "percentage point")}`;
};

/** "900 comparisons that Judge answered are not counted here." */
const answeredByModels = (by: Asked["by_models"], more = "") =>
  `${listed(by.map((m) => `${count(m.compared)}${more}${more ? "" : m.compared === 1 ? " comparison" : " comparisons"} that ${m.name} answered`))} ${by.length === 1 && by[0]!.compared === 1 ? "is" : "are"} not counted here.`;

/** Whose answers these are, and whose are not among them. */
function Whose({ asked }: { asked: Asked }) {
  const { compared, people, brought_in: brought, by_models: by } = asked;
  return (
    <>
      {plural(compared, "comparison")}
      {people > 0 && ` by ${plural(people, "person", "people")}`}.
      {brought > 0 && ` ${brought === compared ? "All" : count(brought)} came in a file.`}
      {by.length > 0 && ` ${answeredByModels(by, " more")}`}
    </>
  );
}

/** What people judged and is in no number here, because it is not final. */
function NotYet({ of }: { of: Schemas["PreferredModels"] }) {
  const { id, workflow } = useProject();
  const { in_review: review, to_judge: more } = of;
  if (!review && !more) return null;
  const at = `/projects/${id}/tasks`;
  const judged = workflow.talk ? "judged conversation" : "judged comparison";
  return (
    <p className="mt-2 text-body text-ink-2">
      Not counted yet:{" "}
      {review > 0 && (
        <NamedLink to={`${at}?state=review`}>
          {plural(review, judged)} that {review === 1 ? "waits" : "wait"} for a review
        </NamedLink>
      )}
      {review > 0 && more > 0 && ", and "}
      {more > 0 && (
        <NamedLink to={`${at}?state=todo`}>
          {plural(more, judged)} that {more === 1 ? "waits" : "wait"} for more people
        </NamedLink>
      )}
      .
    </p>
  );
}

function Head({
  asked,
  counted,
  waiting,
}: {
  asked: Asked;
  counted: React.ReactNode;
  waiting: React.ReactNode;
}) {
  const [best, other] = asked.models as [Model, Model];
  const isPair = asked.models.length === 2;
  const alike = alikeWith(asked.models);
  const areApart = asked.models.some((m) => m.compared_in !== best.compared_in);
  return (
    <Answer
      value={percent(isPair ? best.preferred / best.compared : best.strength.share)}
      below={counted}
      chart={
        isPair ? (
          <HowMuch question={asked} model={best.model} over={best.against[0]!} isLarge />
        ) : (
          <Order models={asked.models} />
        )
      }
    >
      {isPair ? (
        <p>
          <strong className="font-[620]">{best.model}</strong> is preferred in{" "}
          {count(best.preferred)} of {plural(best.compared, "comparison")} with {other.model},{" "}
          {giveOrTake(best)}.
        </p>
      ) : (
        <p>
          <strong className="font-[620]">{best.model}</strong> comes first
          {areApart && " in the group of models with the most comparisons"}. It would be preferred
          to an average one of the models it was compared with {percent(best.strength.share)} of the
          time, {between(best.strength)}.
        </p>
      )}
      <p className="mt-2 text-body text-ink-2">
        {alike.length
          ? `It cannot be told apart from ${namesOf(alike)} yet: the difference could still be chance.`
          : "That is more than chance."}
        {isPair &&
          best.equal > 0 &&
          ` ${best.equal === 1 ? "Once" : `${count(best.equal)} times`} both were equally good.`}{" "}
        <Whose asked={asked} />
      </p>
      <Longer asked={asked} />
      {waiting}
    </Answer>
  );
}

/** With fewer, the share says nothing. */
const LONGER_FROM = 10;

/** Whether people only like what is longer. */
function Longer({ asked: { longer, models } }: { asked: Asked }) {
  if (!longer || longer.compared < LONGER_FROM) return null;
  const [best] = models as [Model];
  const alike = models.length === 2 ? best.at_equal_length : null;
  return (
    <p className="mt-2 text-body text-ink-2">
      The longer answer was preferred {percent(longer.preferred / longer.compared)} of the time,{" "}
      {between(longer)}.
      {alike &&
        ` Among answers of equal length, ${best.model} would be preferred ${percent(alike.share)} of the time, ${between(alike)}, instead of ${percent(best.strength.share)}. Here equally good counts as half.`}
    </p>
  );
}

const namesIn = (models: Model[]) => listed(models.map((m) => m.model));

/** The models in order, with how strong each is and the range in which that lies. */
function Order({ models }: { models: Model[] }) {
  const sets = [...new Set(models.map((m) => m.compared_in))].map((n) =>
    models.filter((m) => m.compared_in === n),
  );
  const hasLength = models.some((m) => m.at_equal_length);
  const number = "num w-14 shrink-0 text-right";
  return (
    <figure>
      <figcaption className="mb-3 flex items-end gap-3 text-body">
        <span className="min-w-0 flex-1 text-balance font-[600]">
          How often each would be preferred to an average one of the others
        </span>
        {hasLength && (
          <>
            <span className="w-14 shrink-0 text-right text-ink-3 text-small">All answers</span>
            <span className="w-14 shrink-0 text-right text-ink-3 text-small">Equally long</span>
          </>
        )}
      </figcaption>
      {sets.length > 1 && (
        <p className="mb-4 text-pretty text-body text-ink-2">
          {namesIn(sets[0]!)} {sets[0]!.length === 1 ? "was" : "were"} never compared with{" "}
          {sets.slice(1).map(namesIn).join(" or with ")}, not even through others. So each group has
          an order of its own.
        </p>
      )}
      <div className="space-y-7">
        {sets.map((set) => (
          <ol key={set[0]!.model} className="space-y-3.5">
            {set.map((m) => (
              <li key={m.model}>
                <p className="mb-1.5 flex items-baseline gap-3 text-body">
                  <span title={m.model} className="min-w-0 flex-1 truncate font-[560]">
                    {m.model}
                  </span>
                  <span className={number}>{percent(m.strength.share)}</span>
                  {hasLength && (
                    <span className={cn(number, "text-ink-2")}>
                      {m.at_equal_length ? percent(m.at_equal_length.share) : "–"}
                    </span>
                  )}
                </p>
                <Range of={m.strength} compared={m.compared} />
              </li>
            ))}
          </ol>
        ))}
      </div>
      <p className="mt-3 text-pretty text-caption text-ink-3">
        From all comparisons together, so it does not matter whom a model met. An average model is
        at 50%, and equally good counts as half. The line shows where the true share lies, with a
        certainty of 95%.
        {hasLength && " “Equally long” is how it would be if all answers had the same length."}
      </p>
    </figure>
  );
}

function Range({ of: { share, low, high }, compared }: { of: Strength; compared: number }) {
  return (
    <Tooltip
      content={`${between({ low, high }).replace("b", "B")}, with a certainty of 95%. From ${plural(compared, "comparison")}`}
    >
      <div className="relative h-4 rounded-[4px] bg-sunken">
        <div
          className="absolute inset-y-0 left-0 rounded-[4px] bg-accent"
          style={{ width: percent(share) }}
        />
        <div
          className="absolute top-1/2 h-0.5 -translate-y-1/2 rounded-full bg-ink ring-2 ring-canvas"
          style={{ left: `${low * 100}%`, width: `${(high - low) * 100}%` }}
        />
        <div aria-hidden className="absolute -inset-y-1 left-1/2 w-px bg-ink-3" />
      </div>
    </Tooltip>
  );
}

/** Every model with every other one. */
function EachOther({ asked }: { asked: Asked }) {
  const pairs = asked.models.flatMap((m, i) =>
    m.against
      .filter((o) => asked.models.findIndex((x) => x.model === o.model) > i)
      .map((over) => ({ model: m.model, over })),
  );
  return (
    <Section title="Each one against each other">
      <ul className="grid gap-x-14 gap-y-8 lg:grid-cols-2">
        {pairs.map(({ model, over }) => (
          <li key={`${model}|${over.model}`}>
            <HowMuch question={asked} model={model} over={over} />
          </li>
        ))}
      </ul>
    </Section>
  );
}

const MOST_COLUMNS = 6;

/** How often each model is preferred in the groups of the map, or for each value of a column. */
function InGroups({ asked, splits }: { asked: Asked; splits: Schemas["SplitChoice"][] }) {
  const { one, set } = useAddress();
  const split = splits.find((s) => s.by === one("by")) ?? splits[0]!;
  const { data, error, refetch } = usePreferred(split.by);
  const groups = data?.questions.find((q) => q.id === asked.id)?.groups ?? [];
  const columns: Column<Group>[] = [
    {
      id: "name",
      header: split.name,
      width: "minmax(9rem,1.6fr)",
      cell: (g) => <span className="truncate font-[560]">{g.name}</span>,
    },
    {
      id: "compared",
      header: "Comparisons",
      width: "6.5rem",
      align: "right",
      cell: (g) => count(g.compared),
    },
    ...asked.models.slice(0, MOST_COLUMNS).map(
      ({ model }): Column<Group> => ({
        id: model,
        header: (
          <span title={model} className="block truncate">
            {model.split("/").at(-1)}
          </span>
        ),
        width: "minmax(6rem,1fr)",
        align: "right",
        cell: (g) => <Won of={g.models.find((m) => m.model === model)} />,
      }),
    ),
  ];
  return (
    <Section
      title="Where each one is preferred"
      description="How often each would be preferred to an average one of the others. In bold where it is better by more than chance."
      actions={
        splits.length > 1 && (
          <Select
            aria-label="Split by"
            value={split.by}
            onChange={(by) => set({ by })}
            options={splits.map((s) => ({ value: s.by, label: s.name }))}
          />
        )
      }
    >
      {error && !data ? (
        <LoadError error={error} retry={refetch} />
      ) : !data ? (
        <Skeleton className="h-40" />
      ) : !data.computed_at ? (
        <NotCounted of={data} />
      ) : (
        <DataTable
          label="Where each one is preferred"
          rows={groups}
          rowKey={(g) => g.name}
          columns={columns}
          empty={<Empty title="No comparison is in one of these groups" />}
        />
      )}
    </Section>
  );
}

function Won({ of }: { of: Group["models"][number] | undefined }) {
  if (!of?.compared) return <span className="text-ink-3">–</span>;
  const { share, low, high } = of.strength;
  return (
    <Tooltip
      content={`${between({ low, high }).replace("b", "B")}, from ${plural(of.compared, "comparison")}`}
    >
      <span className={cn("num", low > 0.5 ? "font-[700]" : "text-ink-2")}>{percent(share)}</span>
    </Tooltip>
  );
}

const SHADES = ["bg-accent", "bg-accent/65", "bg-accent/35"];
const OTHERS = ["bg-ink-3", "bg-ink-3/65", "bg-ink-3/35"];

/** One model over another in one bar, from much better on the left to much worse on the right. */
function HowMuch({
  question,
  model,
  over,
  isLarge,
}: {
  question: Asked;
  model: string;
  over: Over;
  isLarge?: boolean;
}) {
  const { label_schema: schema } = useProject();
  const asked = schema.questions?.find((q) => q.id === question.id);
  const most = Math.max(...comparisons(asked ?? {}));
  const lost = over.compared - over.preferred - over.equal;
  const parts = over.steps.length
    ? over.steps
        .toSorted((a, b) => b.by - a.by)
        .map(({ by, count }) => ({
          count,
          words: comparedInWords(asked, -by, [model, over.model]),
          look: by ? (by > 0 ? SHADES : OTHERS)[most - Math.abs(by)] : "bg-line-2",
        }))
    : [
        { count: over.preferred, words: `${model} is better`, look: SHADES[0] },
        { count: over.equal, words: "Equally good", look: "bg-line-2" },
        { count: lost, words: `${over.model} is better`, look: OTHERS[0] },
      ].filter((p) => p.count);
  return (
    <figure>
      <figcaption className="mb-2 flex justify-between gap-6 text-body">
        <Side name={model} share={over.preferred / over.compared} />
        <Side name={over.model} share={lost / over.compared} isRight />
      </figcaption>
      <div className={cn("flex gap-0.5", isLarge ? "h-14" : "h-6")}>
        {parts.map((p) => (
          <Tooltip key={p.words} content={`${p.words}: ${plural(p.count, "time")}`}>
            <div
              role="img"
              aria-label={`${p.words}: ${plural(p.count, "time")}`}
              className={cn("min-w-1 rounded-[4px]", p.look)}
              style={{ flex: `${p.count} 1 0` }}
            />
          </Tooltip>
        ))}
      </div>
      {isLarge && (
        <ul className="mt-3 flex flex-wrap gap-x-5 gap-y-1 text-ink-2 text-small">
          {parts.map((p) => (
            <li key={p.words} className="flex items-center gap-2">
              <span aria-hidden className={cn("size-2.5 shrink-0 rounded-[3px]", p.look)} />
              {p.words} <span className="num text-ink-3">{count(p.count)}</span>
            </li>
          ))}
        </ul>
      )}
    </figure>
  );
}

const Side = ({ name, share, isRight }: { name: string; share: number; isRight?: boolean }) => (
  <span className={cn("min-w-0", isRight && "text-right")}>
    <span className="block truncate font-[600]">{name}</span>
    <span className="num text-ink-2">{percent(share)}</span>
  </span>
);

/** The comparisons that the best model lost by the most: what there is to learn from. */
function Lost({ asked }: { asked: Asked }) {
  const { label_schema: schema } = useProject();
  const question = schema.questions?.find((q) => q.id === asked.id);
  const best = asked.models[0]!;
  const lost = best.against
    .flatMap((o) => o.lost.map((e) => ({ ...e, winner: o.model })))
    .toSorted((a, b) => b.by - a.by)
    .slice(0, 8);
  if (!lost.length) return null;
  return (
    <Section title={`Where ${best.model} was worse`}>
      <ul className="divide-y divide-line border-y">
        {lost.map((e) => (
          <li key={`${e.task_id}|${e.turn}|${e.winner}`} className="group relative">
            <Link
              to={`/tasks/${e.task_id}`}
              className="flex items-baseline gap-6 py-3.5 text-body after:absolute after:inset-0 after:-mx-3 after:rounded-md hover:after:bg-hover max-sm:flex-col max-sm:gap-1"
            >
              <span className="line-clamp-2 min-w-0 flex-1 text-pretty">{e.asked}</span>
              <span className="shrink-0 text-ink-2 text-small">
                {question?.type === "preference"
                  ? comparedInWords(question, -e.by, [e.winner, best.model])
                  : `${e.winner} is better`}
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </Section>
  );
}
