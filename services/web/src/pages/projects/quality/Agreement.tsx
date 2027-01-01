/** Whether people say the same about the same thing, and what they take for what. */
import { useMemo } from "react";
import { api, type Schemas } from "@/api/client";
import { useAddress } from "@/lib/address";
import { count, firstName, percent, plural } from "@/lib/format";
import { titlesOf } from "@/lib/labels";
import { useCanInProject, useProject } from "@/shell/project";
import {
  ButtonLink,
  type Column,
  DataTable,
  DownloadLink,
  LoadError,
  Meter,
  Popover,
  Section,
  Sheet,
  Strip,
  type StripPoint,
  Swatch,
  TextButton,
  Thumb,
  ticksBetween,
} from "@/ui";
import { tasksAt } from "../parts";
import { Alone } from "./Alone";
import { AboutClass, BeyondChance, BeyondSaid, PairClasses, Ranged, Reported } from "./Beyond";
import { Combined } from "./Combined";
import { DisputedCriteria } from "./Criteria";
import { DifferenceList, Part, useDifferences, Where } from "./Differences";
import { ExampleTile } from "./Examples";
import { MixedUp, MixupTile, Said, type Sides, TWO_PEOPLE } from "./Mixed";
import { keyOf, type Mixup, saidKey, sharedOf, timesOf, type Use } from "./mixups";
import { Pairs } from "./Pairs";
import {
  Answer,
  Counted,
  IN_SHEET,
  Named,
  NamedLink,
  NotCounted,
  PICTURES,
  PictureSkeletons,
  Rows,
  SortBy,
  useColors,
  useFew,
  useQuality,
  useSorted,
} from "./shared";
import { beyondChance, commonScale, ENOUGH, howCounted } from "./words";

type ClassAgreement = Schemas["ClassAgreement"];
type Quality = NonNullable<ReturnType<typeof useQuality>["data"]>;

/** What every sheet of this page has in the address. */
const CLOSED = { class: null, a: null, b: null, mix: null, all: null, answer: null };

export default function Agreement() {
  const { data, error, refetch } = useQuality();
  const differences = useDifferences();
  const { one, openPanel } = useAddress();
  if (error && !data) return <LoadError error={error} retry={refetch} />;
  if (!data) return <Rows />;
  if (!data.computed_at) return <NotCounted of={data} />;
  if (!data.compared_items) return <Alone />;
  const found = differences.data;
  const isSheet = one("class") !== null || one("a") !== null;
  return (
    <>
      <Head data={data} differences={found} />
      {differences.error && !found && (
        <LoadError error={differences.error} retry={differences.refetch} className="mt-12" />
      )}
      {!found && !differences.error && (
        <ul className={`${PICTURES} mt-12`}>
          <PictureSkeletons n={4} />
        </ul>
      )}
      {found && (
        <MixedUp
          mixups={found.mixups}
          uses={found.uses}
          sides={TWO_PEOPLE}
          onOpen={(mix) => openPanel({ ...CLOSED, all: one("all"), mix })}
          onUse={(answer) => openPanel({ ...CLOSED, all: one("all"), answer })}
        />
      )}
      <Combined />
      <Classes classes={data.classes} />
      <Reported measures={data.measures} />
      {data.rubrics.length > 0 && <Rubrics rubrics={data.rubrics} classes={data.classes} />}
      {!!data.criteria?.differ && <DisputedCriteria of={data.criteria} />}
      {found && <Hardest examples={found.examples} />}
      {data.pairs.length > 0 && <Pairs pairs={data.pairs} />}
      <Details of={data} />
      {found && !isSheet && (
        <>
          <MixupSheet of={found.mixups.find((m) => keyOf(m) === one("mix"))} uses={found.uses} />
          <AnswerSheet of={found} />
        </>
      )}
    </>
  );
}

function Head({
  data,
  differences,
}: {
  data: Quality;
  differences: Schemas["Differences"] | undefined;
}) {
  const { id, label_schema: schema, progress } = useProject();
  const canReview = useCanInProject("task.review");
  const canExport = useCanInProject("labels.export");
  const { openPanel } = useAddress();
  const worst = differences?.mixups[0];
  const several = (schema.questions?.length ?? 0) > 1;
  const asked = several && worst?.question;
  const waiting = progress.review ?? 0;
  return (
    <Answer
      value={percent(data.agreement)}
      actions={
        <>
          {canReview && waiting > 0 && (
            <ButtonLink variant="need" to={`/projects/${id}/label?stage=review`}>
              Review {plural(waiting, "task")}
            </ButtonLink>
          )}
          {canExport && data.beyond_chance && data.agreement !== null && (
            <DownloadLink path={`/projects/${id}/quality/paper.zip`} query={{}} size="md">
              Download for a paper
            </DownloadLink>
          )}
        </>
      }
      below={
        <>
          <Counted of={data} />
          <HowCounted measures={data.measures} />
        </>
      }
      chart={differences && <Spread classes={data.classes} uses={differences.uses} />}
    >
      <p>
        is how much people agree on the{" "}
        <NamedLink to={tasksAt(id, { state: ["done", "review"], agreement: "1" })}>
          {plural(data.compared_items, "task")}
        </NamedLink>{" "}
        that several of them labeled.
        {worst ? (
          <>
            {" "}
            Mixed up most:{" "}
            <Named
              end={asked ? "," : "."}
              onClick={() => openPanel({ ...CLOSED, mix: keyOf(worst) })}
            >
              <MixupName of={worst} />
            </Named>
            {asked && ` in “${asked}”.`}
          </>
        ) : (
          differences &&
          (differences.examples.some((e) => e.differences.some((d) => d.value_count))
            ? " They marked the same things, but wrote different values."
            : " Nothing was mixed up.")
        )}
      </p>
      <BeyondChance data={data} />
    </Answer>
  );
}

function MixupName({ of: m }: { of: Mixup }) {
  const { label_schema: schema } = useProject();
  const question = schema.questions?.find((q) => q.id === m.question_id);
  if (m.a_name !== null && m.b_name !== null)
    return (
      <>
        {m.a_name} and {m.b_name}
      </>
    );
  const name = m.a_name ?? m.b_name;
  // Of several answers one can be left out. Where there is only one, all of it is missing.
  if (question)
    return (
      <>{question.type === "multiselect" ? `${name} and not ${name}` : `${name} and no answer`}</>
    );
  return <>{name}, which one of them did not mark</>;
}

/**
 * Every class and question on one line, the least shared at the left. Where a project asks one
 * thing only, its answers, because that is where the differences are.
 */
function Spread({ classes, uses }: { classes: ClassAgreement[]; uses: Use[] }) {
  const { openPanel } = useAddress();
  const colorOf = useColors();
  const isSingle = classes.length === 1 && uses.length > 2;
  const points = useMemo<StripPoint[]>(() => {
    const found = isSingle
      ? uses.map((u) => ({
          id: saidKey(u),
          name: u.name,
          value: sharedOf(u) ?? 1,
          color: u.color,
          isFaint: timesOf(u) < ENOUGH,
          note: `Given ${plural(timesOf(u), "time")}, ${count(u.both)} by both`,
        }))
      : classes
          .filter((c) => c.agreement !== null && c.item_count > 0)
          .map((c) => ({
            id: c.class_id,
            name: c.name,
            value: c.agreement!,
            color: colorOf(c.class_id),
            isFaint: c.item_count < ENOUGH,
            note: `On ${plural(c.item_count, "task")}`,
          }));
    return found.sort((a, b) => a.value - b.value);
  }, [isSingle, classes, uses, colorOf]);
  if (points.length < 2) return null;
  const lowest = points[0]!.value;
  if (lowest === 1) return null; // everything at one place says nothing
  const low = Math.max(0, Math.floor(lowest * 20 - 0.5) / 20);
  return (
    <figure>
      <figcaption>
        <h2 className="font-[600] text-body">
          {isSingle ? "How often others give the same answer" : "How much people agree about each"}
        </h2>
      </figcaption>
      <Strip
        className="mt-1"
        label={isSingle ? "Answers by how often they are shared" : "Classes by agreement"}
        points={points}
        domain={[low, 1]}
        ticks={ticksBetween([low, 1], 4)}
        format={(v) => percent(v)}
        onSelect={(id) => openPanel({ ...CLOSED, [isSingle ? "answer" : "class"]: id })}
      />
      {points.some((p) => p.isFaint) && (
        <p className="mt-1 text-caption text-ink-3">
          A ring stands for fewer than {ENOUGH} {isSingle ? "times" : "tasks"}, too few to say much.
        </p>
      )}
    </figure>
  );
}

function HowCounted({ measures }: { measures: Quality["measures"] }) {
  const { label_schema } = useProject();
  return (
    <Popover
      className="w-96 max-w-[90vw] text-small"
      trigger={<TextButton className="mt-1">How this is counted</TextButton>}
    >
      <p className="text-pretty">{howCounted(label_schema, measures)}</p>
      <p className="mt-3 text-pretty">
        <strong className="font-semibold">Beyond chance</strong> says how much of the agreement is
        more than luck: 1 is perfect, 0 is what guessing would give, and below 0 is worse than that.
        For questions it is Krippendorff's alpha of the answers. For what people mark, guessing is
        how much labels of different tasks are alike. It is a dash where everybody always said the
        same, because then there is nothing to measure.
      </p>
      <p className="mt-3 text-pretty">
        <strong className="font-semibold">Surely</strong> means with a certainty of 95%, if these
        tasks are a fair sample of all. Each task weighs the same. Who was asked because the first
        people disagreed does not count, as they see the hardest tasks only.
      </p>
    </Popover>
  );
}

/** What the drawing of a range says. */
const BAND =
  "The band shows where the number beyond chance surely lies: the thin line is guessing, and the right end is perfect.";

function Classes({ classes }: { classes: ClassAgreement[] }) {
  const { one, openPanel } = useAddress();
  const colorOf = useColors();
  const { rows, sort, onSort } = useSorted(
    classes,
    {
      name: (c) => c.name,
      agreement: (c) => (c.item_count ? c.agreement : null),
      alpha: (c) => c.alpha,
      items: (c) => c.item_count,
    },
    { column: "agreement", descending: false },
  );
  const { few, more } = useFew(rows);
  const scale = commonScale(classes.map((c) => c.low ?? c.alpha));
  const columns: Column<ClassAgreement>[] = [
    {
      id: "name",
      header: "Class or question",
      width: "minmax(12rem,2fr)",
      sortable: true,
      cell: (c) => (
        <span className="flex min-w-0 items-center gap-2" title={c.name}>
          {colorOf(c.class_id) && <Swatch color={colorOf(c.class_id)!} />}
          <span className="truncate">{c.name}</span>
        </span>
      ),
    },
    {
      id: "agreement",
      header: "Agreement",
      width: "minmax(10rem,1fr)",
      sortable: true,
      phone: "aside",
      cell: (c) =>
        c.item_count && c.agreement === null ? (
          <span className="text-ink-3">Own words</span>
        ) : c.item_count ? (
          <span className="flex items-center gap-3">
            <Meter value={c.agreement ?? 0} className="w-24 max-sm:w-14" />
            <span className="num">{percent(c.agreement)}</span>
          </span>
        ) : (
          <span className="text-ink-3">Not used</span>
        ),
    },
    {
      id: "alpha",
      header: "Beyond chance",
      width: "minmax(12rem,1.2fr)",
      align: "right",
      sortable: true,
      cell: (c) =>
        c.coefficient && (
          <Ranged
            {...c}
            value={c.alpha}
            low={c.low}
            high={c.high}
            domain={scale}
            text={beyondChance(c.alpha)}
          />
        ),
    },
    {
      id: "items",
      header: "Tasks",
      width: "minmax(4.5rem,0.4fr)",
      align: "right",
      sortable: true,
      cell: (c) => count(c.item_count),
    },
  ];
  return (
    <Section
      title={classes.length > 1 ? "Classes and questions" : "In numbers"}
      description={
        classes.length > 1
          ? `Those that people agree least about may need a better definition. ${BAND}`
          : BAND
      }
    >
      <SortBy
        sort={sort}
        onSort={onSort}
        options={[
          { value: "agreement", label: "Agreement" },
          { value: "alpha", label: "Beyond chance" },
          { value: "items", label: "Tasks" },
          { value: "name", label: "Name" },
        ]}
      />
      <DataTable
        label="Agreement by class and question"
        className="-mx-3"
        rows={few}
        columns={columns}
        rowKey={(c) => c.class_id}
        rowHeight={44}
        sort={sort}
        onSort={onSort}
        current={one("class")}
        onOpen={(c) => openPanel({ ...CLOSED, class: c.class_id })}
      />
      {more}
    </Section>
  );
}

function Rubrics({
  rubrics,
  classes,
}: {
  rubrics: Schemas["RubricAgreement"][];
  classes: ClassAgreement[];
}) {
  const { openPanel } = useAddress();
  const criteria = new Map(classes.map((c) => [c.class_id, c]));
  return (
    <Section
      title="Rubrics"
      description="How close the weighted scores of two people are, and the criteria behind them."
    >
      <div className="grid gap-x-14 gap-y-10 lg:grid-cols-2">
        {rubrics.map((r) => (
          <div key={r.group}>
            <p className="flex items-baseline gap-3 border-b pb-2.5">
              <span className="flex-1 font-[600] text-body">{r.group}</span>
              <span className="num text-body">{percent(r.agreement)} alike</span>
              <span className="num text-ink-3 text-small">
                {beyondChance(r.alpha)} beyond chance
              </span>
            </p>
            <ul className="divide-y divide-line">
              {(r.criteria.length > 1 ? r.criteria : []).map((id) => {
                const c = criteria.get(id);
                return (
                  <li key={id}>
                    <button
                      type="button"
                      onClick={() => openPanel({ ...CLOSED, class: id })}
                      className="flex min-h-11 w-full items-center gap-4 rounded-sm text-left text-small hover:bg-hover"
                    >
                      <span className="min-w-0 flex-1 py-2 text-ink-2">{c?.name}</span>
                      <Meter value={c?.agreement ?? 0} />
                      <span className="num w-10 text-right">{percent(c?.agreement)}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </div>
    </Section>
  );
}

function Hardest({ examples }: { examples: Schemas["ExampleOut"][] }) {
  const { id } = useProject();
  if (!examples.length) return null;
  return (
    <Section
      title="Tasks people agree least about"
      actions={
        <ButtonLink size="sm" variant="ghost" to={tasksAt(id, { agreement: "0.99" })}>
          All of them
        </ButtonLink>
      }
    >
      <ul className={PICTURES}>
        {examples.slice(0, 10).map((e) => (
          <ExampleTile key={e.task.id} example={e} most={1} aside={percent(e.score)} />
        ))}
      </ul>
    </Section>
  );
}

const WIDE = "w-[min(38rem,100vw)]";

/** One pair of classes or answers: how often, what to do about it, and where it happened. */
function MixupSheet({ of: m, uses }: { of: Mixup | undefined; uses: Use[] }) {
  const { id, ontology } = useProject();
  const { closePanel } = useAddress();
  const manage = useCanInProject("project.manage");
  const canReview = useCanInProject("task.review");
  const { data: doubts } = api.useQuery(
    "get",
    "/projects/{project_id}/doubts",
    { params: { path: { project_id: id } } },
    { enabled: !!m && canReview },
  );
  const said = (key: string) => uses.find((u) => u.question_id === m?.question_id && u.id === key);
  const open = doubts?.doubts.find(
    (d) =>
      d.kind === "differ" &&
      d.open > 0 &&
      (d.question_id ?? null) === (m?.question_id ?? null) &&
      d.sides.length === 2 &&
      d.sides.every((s) => [m?.a_name, m?.b_name].includes(s.name)),
  );
  const parts = m ? [said(m.a), said(m.b)].filter((u) => u !== undefined) : [];
  return (
    <Sheet
      open={!!m}
      onOpenChange={(on) => !on && closePanel({ mix: null })}
      title={
        m &&
        (m.b_name && m.a_name ? `${m.a_name} or ${m.b_name}` : `${m.a_name ?? m.b_name} or nothing`)
      }
      className={WIDE}
    >
      {m && (
        <>
          {m.question && <p className="mb-2 text-ink-2 text-small">{m.question}</p>}
          <p className="text-pretty text-heading">
            Two people differed about this{" "}
            <strong className="num font-[620]">{plural(m.count, "time")}</strong>, in{" "}
            {plural(m.tasks, "task")}.
          </p>
          <ul className="mt-2 space-y-0.5 text-body text-ink-2">
            {parts.map((u) => (
              <li key={u.id}>
                When one says <Said name={u.name} color={u.color} />, another does too in{" "}
                <span className="num text-ink">{percent(sharedOf(u))}</span>.
              </li>
            ))}
          </ul>
          <div className="mt-4 flex flex-wrap gap-2.5">
            {open && (
              <ButtonLink variant="need" size="sm" to={tasksAt(id, { doubt: open.id })}>
                Settle the {plural(open.open, "open task")}
              </ButtonLink>
            )}
            {manage && (
              <ButtonLink size="sm" to={`/schemas/${ontology.ontology_id}`}>
                Improve the definition
              </ButtonLink>
            )}
          </div>
          <Where mixup={m} />
        </>
      )}
    </Sheet>
  );
}

/** One answer or class: how often it is shared, what it is taken for, and what it looks like. */
function AnswerSheet({ of }: { of: Schemas["Differences"] }) {
  const { one, openPanel, closePanel } = useAddress();
  const { id, modality, label_schema: schema } = useProject();
  const u = of.uses.find((x) => saidKey(x) === one("answer"));
  const mixups = of.mixups.filter(
    (m) => u && m.question_id === u.question_id && [m.a, m.b].includes(u.id),
  );
  return (
    <Sheet
      open={!!u}
      onOpenChange={(on) => !on && closePanel({ answer: null })}
      title={u?.name}
      className={WIDE}
    >
      {u && (
        <>
          {u.question_id && (
            <p className="mb-2 text-ink-2 text-small">{titlesOf(schema).get(u.question_id)}</p>
          )}
          <p className="text-pretty text-heading">
            When one says <Said name={u.name} color={u.color} />, another does too in{" "}
            <strong className="num font-[620]">{percent(sharedOf(u))}</strong>.
          </p>
          <p className="mt-1 text-body text-ink-2">
            Given {plural(timesOf(u), "time")}, {count(u.both)} by both.
          </p>
          {mixups.length > 0 ? (
            <Part title="Mixed up with">
              <ul className={IN_SHEET}>
                {mixups.map((m) => (
                  <MixupTile
                    key={keyOf(m)}
                    of={m}
                    sides={TWO_PEOPLE}
                    onOpen={() => openPanel({ answer: null, mix: keyOf(m) })}
                  />
                ))}
              </ul>
            </Part>
          ) : (
            <p className="mt-4 text-body">It was never mixed up with anything.</p>
          )}
          {u.looks.length > 0 && (
            <Part title={`Both say ${u.name}`}>
              <ul className={IN_SHEET}>
                {u.looks.map((look, i) => (
                  <li key={look.thumb_url ?? i}>
                    <Thumb
                      item={{ ...look, modality }}
                      className="aspect-[4/3] w-full rounded-md"
                    />
                  </li>
                ))}
              </ul>
            </Part>
          )}
          <ButtonLink size="sm" className="mt-7" to={tasksAt(id, { class: u.question_id ?? u.id })}>
            {u.question_id ? "Tasks with an answer to this question" : `Tasks with ${u.name}`}
          </ButtonLink>
        </>
      )}
    </Sheet>
  );
}

/** What is behind the class or the pair of people in the address. */
function Details({ of: { classes, pairs, measures } }: { of: Quality }) {
  const { one, closePanel } = useAddress();
  const chosen = classes.find((c) => c.class_id === one("class"));
  const [a, b] = [one("a"), one("b")];
  const pair = pairs.find((p) => [p.a.id, p.b.id].sort().join() === [a, b].sort().join());
  const [first, second] = pair ? (pair.a.id === a ? [pair.a, pair.b] : [pair.b, pair.a]) : [];
  const names = first && second && ([first.name, second.name] as const);
  return (
    <Sheet
      open={!!chosen || !!pair}
      onOpenChange={(open) => !open && closePanel(CLOSED)}
      title={names ? `${names[0]} and ${names[1]}` : chosen?.name}
      className={WIDE}
    >
      {pair && names ? (
        <>
          <p className="mb-1 text-heading">
            They agree <strong className="num font-[620]">{percent(pair.agreement)}</strong> on the{" "}
            {plural(pair.item_count, "task")} both labeled.
          </p>
          <p className="text-body text-ink-2">
            <BeyondSaid of={{ ...pair, value: pair.kappa }} />
          </p>
          <PairClasses rows={pair.by_class ?? []} classes={classes} />
          <DifferenceList of={{ user_id: a!, other_id: b! }} sides={against(names[1])} />
        </>
      ) : (
        chosen && (
          <>
            <p className="mb-1 text-heading">
              People agree <strong className="num font-[620]">{percent(chosen.agreement)}</strong>{" "}
              about this on {plural(chosen.item_count, "task")}.
            </p>
            <AboutClass of={chosen} measures={measures} />
            <DifferenceList of={{ class_id: chosen.class_id }} sides={TWO_PEOPLE} />
          </>
        )
      )}
    </Sheet>
  );
}

/** The words for what a second person said instead. */
export function against(name: string): Sides {
  const first = firstName(name);
  return {
    between: `${first} says`,
    missed: `${first} marked nothing`,
    extra: "Nothing",
    rows: "",
    columns: first,
  };
}
