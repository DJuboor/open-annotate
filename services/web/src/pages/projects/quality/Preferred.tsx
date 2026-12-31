/** Which model people prefer: how often, by how much, and how sure that is. */
import { Link } from "react-router";
import { api, type Schemas } from "@/api/client";
import { useAddress } from "@/lib/address";
import { cn } from "@/lib/cn";
import { count, percent, plural } from "@/lib/format";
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

/** The result in a few words and one picture, for the overview. */
export function PreferredInBrief() {
  const { id } = useProject();
  const { data } = usePreferred();
  const asked = data?.questions[0];
  const best = asked?.models[0];
  if (!asked || !best) return null;
  return (
    <section className="mt-12">
      <h2 className="text-balance font-[640] text-title leading-8 tracking-[-0.018em]">
        <Link to={`/projects/${id}/quality/preferred`} className="hover:underline">
          {best.is_better ? `People prefer ${best.model}` : "No model is clearly preferred yet"}
        </Link>
      </h2>
      <p className="mt-1.5 mb-6 text-body text-ink-2">
        {best.is_better ? "In" : `${best.model} was better in`} {count(best.preferred)} of{" "}
        {plural(best.compared, "comparison")}, {giveOrTake(best)}.
        {!best.is_better && " That could still be chance."}
        {data.questions.length > 1 && (
          <>
            {" "}
            This is about “{asked.title}”.{" "}
            <Link
              to={`/projects/${id}/quality/preferred`}
              className="text-accent-ink hover:underline"
            >
              See the other {count(data.questions.length - 1)}
            </Link>
          </>
        )}
      </p>
      {asked.models.length === 2 ? (
        <HowMuch question={asked} model={best.model} over={best.against[0]!} isLarge />
      ) : (
        <Shares models={asked.models} />
      )}
    </section>
  );
}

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
  const asked = data.questions.find((q) => q.id === one("question")) ?? data.questions[0];
  if (!asked)
    return (
      <>
        <Nothing />
        <NotYet of={data} />
      </>
    );
  return (
    <>
      {data.questions.length > 1 && (
        <Select
          aria-label="Question"
          className="mb-8 w-full max-w-sm"
          value={asked.id}
          onChange={(question) => set({ question })}
          options={data.questions.map((q) => ({ value: q.id, label: q.title }))}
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
function Nothing() {
  const { id, workflow } = useProject();
  const { talk } = workflow;
  if (talk?.answers === 1)
    return (
      <Empty title="One model answers here, so there is nothing to compare">
        How people rated it is on the overview. A project in which two models answer shows which of
        them people prefer.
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
  const [best, ...others] = asked.models as [Model, ...Model[]];
  const other = others.length === 1 ? others[0]!.model : "the others";
  return (
    <Answer
      value={percent(best.preferred / best.compared)}
      below={counted}
      chart={
        others.length === 1 ? (
          <HowMuch question={asked} model={best.model} over={best.against[0]!} isLarge />
        ) : (
          <Shares models={asked.models} />
        )
      }
    >
      <p>
        <strong className="font-[620]">{best.model}</strong> is preferred in {count(best.preferred)}{" "}
        of {plural(best.compared, "comparison")} with {other}, {giveOrTake(best)}.
      </p>
      <p className="mt-2 text-body text-ink-2">
        {best.is_better
          ? "That is more than chance."
          : "It could still be chance: these comparisons do not say yet which one is better."}
        {best.equal > 0 &&
          ` ${best.equal === 1 ? "Once" : `${count(best.equal)} times`} both were equally good.`}
      </p>
      {waiting}
    </Answer>
  );
}

/** How often each model is preferred, with the range in which the true share lies. */
function Shares({ models }: { models: Model[] }) {
  return (
    <figure>
      <figcaption className="mb-3 font-[600] text-body">How often each one is preferred</figcaption>
      <ul className="space-y-3.5">
        {models.map((m) => {
          const share = m.preferred / m.compared;
          return (
            <li key={m.model}>
              <p className="mb-1.5 flex items-baseline gap-3 text-body">
                <span className="min-w-0 flex-1 truncate font-[560]">{m.model}</span>
                <span className="num text-ink-3 text-small">
                  {plural(m.compared, "comparison")}
                </span>
                <span className="num">{percent(share)}</span>
              </p>
              <Tooltip
                content={`Between ${percent(m.low)} and ${percent(m.high)}, with a certainty of 95%`}
              >
                <div className="relative h-4 rounded-[4px] bg-sunken">
                  <div
                    className="absolute inset-y-0 left-0 rounded-[4px] bg-accent"
                    style={{ width: percent(share) }}
                  />
                  <div
                    className="absolute top-1/2 h-0.5 -translate-y-1/2 rounded-full bg-ink ring-2 ring-canvas"
                    style={{
                      left: `${m.low * 100}%`,
                      width: `${(m.high - m.low) * 100}%`,
                    }}
                  />
                </div>
              </Tooltip>
            </li>
          );
        })}
      </ul>
      <p className="mt-3 text-caption text-ink-3">
        The line shows where the true share lies, with a certainty of 95%.
      </p>
    </figure>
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
      description="A share in bold is more than chance."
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
  return (
    <Tooltip
      content={`Preferred in ${count(of.preferred)} of ${plural(of.compared, "comparison")}, ${giveOrTake(of)}`}
    >
      <span className={cn("num", of.is_better ? "font-[700]" : "text-ink-2")}>
        {percent(of.preferred / of.compared)}
      </span>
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
