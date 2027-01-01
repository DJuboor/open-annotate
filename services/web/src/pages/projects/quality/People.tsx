/** How everybody works and how good the result is, to talk with each other about it. */
import { useMemo } from "react";
import { api, type Schemas } from "@/api/client";
import { useAddress } from "@/lib/address";
import { cn } from "@/lib/cn";
import { count, duration, percent, plural } from "@/lib/format";
import { usePeriod } from "@/lib/period";
import { useShortcuts } from "@/lib/shortcuts";
import { useProject } from "@/shell/project";
import {
  ButtonLink,
  type Column,
  DailyColumns,
  DataTable,
  Empty,
  LoadError,
  PeriodPicker,
  Person,
  periodInWords,
  SearchInput,
  Section,
  Segmented,
  Spark,
} from "@/ui";
import { useCombined } from "./Combined";
import { PersonSheet } from "./PersonSheet";
import { SpeedAndResult } from "./SpeedAndResult";
import {
  Answer,
  Named,
  Rows,
  SortBy,
  useFew,
  useQuality,
  useSorted,
  whileCounting,
} from "./shared";
import {
  ENOUGH,
  fastAndWrong,
  inParts,
  MEASURES,
  type Measure,
  measured,
  measuresFor,
  median,
  quantile,
  tooAlike,
} from "./words";

export type PersonStats = Schemas["PersonStats"];

export function useStats(since: string, until: string) {
  const { id } = useProject();
  return api.useQuery(
    "get",
    "/projects/{project_id}/stats",
    { params: { path: { project_id: id }, query: { since, until } } },
    { ...whileCounting, placeholderData: (before) => before },
  );
}

/** A share, and next to a small one how little it is based on. */
export function Share({
  value,
  of,
  unit = "task",
}: {
  value: number | null;
  of: number;
  unit?: string;
}) {
  if (value == null || !of) return <span className="text-ink-3">–</span>;
  if (of >= ENOUGH) return <span>{percent(value)}</span>;
  return (
    <span className="text-ink-3" title={`${plural(of, unit)}, too few to say`}>
      {percent(value)} of {count(of)}
    </span>
  );
}

const Amount = ({ value }: { value: number }) =>
  value ? count(value) : <span className="text-ink-3">–</span>;

type Together = Map<string, Schemas["CombinedPerson"]>;

/** The columns, and on a phone the chosen measure at the end of the first line. */
function columnsFor(by: Measure | null, together: Together): Column<PersonStats>[] {
  const share = (id: Measure): Column<PersonStats> => ({
    id,
    header: MEASURES[id].name,
    width: id === "accepted" ? "minmax(7.5rem,0.7fr)" : "minmax(5.5rem,0.7fr)",
    align: "right",
    sortable: true,
    phone: id === by ? "aside" : "hidden",
    cell: (p) => <Share value={MEASURES[id].value(p)} of={MEASURES[id].of(p)} />,
  });
  return [
    {
      id: "name",
      header: "Person",
      width: "minmax(10rem,1.6fr)",
      sortable: true,
      cell: (p) => <Person user={p.user} size="md" />,
    },
    {
      id: "labeled",
      header: "Labeled",
      width: "minmax(4.5rem,0.6fr)",
      align: "right",
      sortable: true,
      cell: (p) => <Amount value={p.submitted} />,
    },
    {
      id: "reviewed",
      header: "Reviewed",
      width: "minmax(5rem,0.6fr)",
      align: "right",
      sortable: true,
      cell: (p) => <Amount value={p.reviewed} />,
    },
    {
      id: "time",
      header: "Usual time",
      width: "minmax(5.5rem,0.7fr)",
      align: "right",
      sortable: true,
      cell: (p) =>
        p.median_task_ms == null ? (
          <span className="text-ink-3">–</span>
        ) : (
          <span className={cn(p.submitted < ENOUGH && "text-ink-3")}>
            {duration(p.median_task_ms)}
          </span>
        ),
    },
    share("accepted"),
    share("agreement"),
    share("gold"),
    ...(together.size
      ? [
          {
            id: "together",
            header: "As all say",
            width: "minmax(5.5rem,0.7fr)",
            align: "right",
            sortable: true,
            phone: "hidden",
            cell: ({ user }) => (
              <Share
                value={together.get(user.id)?.share ?? null}
                of={together.get(user.id)?.count ?? 0}
                unit="answer"
              />
            ),
          } satisfies Column<PersonStats>,
        ]
      : []),
    {
      id: "activity",
      header: "Tasks each day",
      width: "10.5rem",
      phone: "hidden",
      cell: (p) => (
        <Spark
          values={inParts(p.submitted_by_day.map((n, i) => n + (p.reviewed_by_day[i] ?? 0)))}
          label={`Tasks of ${p.user.name} over the period`}
        />
      ),
    },
  ];
}

/** What the panel of somebody shows, which begins anew with the next person. */
const NO_PART = { part: null, mix: null, all: null };

export default function People() {
  const { id, last_activity_at, workflow } = useProject();
  const period = usePeriod();
  const { one, set, openPanel, closePanel } = useAddress();
  const { data, error, refetch } = useStats(period.since, period.until);
  const combined = useCombined().data?.people;
  const together: Together = useMemo(
    () => new Map(combined?.map((c) => [c.user.id, c])),
    [combined],
  );
  const query = one("q") ?? "";
  const found = useMemo(() => {
    const wanted = query.toLowerCase();
    return (data?.people ?? []).filter((p) =>
      `${p.user.name} ${p.user.email}`.toLowerCase().includes(wanted),
    );
  }, [data, query]);
  const { rows, sort, onSort } = useSorted<PersonStats>(
    found,
    {
      name: (p) => p.user.name,
      labeled: (p) => p.submitted,
      reviewed: (p) => p.reviewed,
      time: (p) => p.median_task_ms,
      accepted: (p) => p.accepted_first_time,
      agreement: (p) => p.agreement,
      gold: (p) => p.gold_score,
      together: (p) => together.get(p.user.id)?.share,
    },
    { column: "labeled", descending: true },
  );
  useShortcuts([
    {
      keys: "/",
      label: "Find a person",
      group: "List",
      run: () => document.querySelector<HTMLInputElement>("[data-find-person]")?.focus(),
    },
  ]);
  const open = (id: string) => openPanel({ person: id, ...NO_PART });
  if (error && !data) return <LoadError error={error} retry={refetch} />;
  if (!data) return <Rows />;
  const { people } = data;
  const { usable, best } = measuresFor(people);
  const by = usable.find((m) => m === one("by")) ?? best;
  const columns = columnsFor(by, together);
  const days = data.days.map((d) => d.day);
  const isTeam = by && measured(people, by).filter((p) => p.median_task_ms !== null).length >= 3;
  const picker = <PeriodPicker value={period} onChange={period.set} />;
  const broughtIn = !last_activity_at && data.progress.done + data.progress.review > 0;
  if (!people.length)
    return (
      <>
        {broughtIn ? (
          <Empty
            title="Nobody has worked here yet"
            action={
              (workflow.labels_per_item ?? 1) > 1 && (
                <ButtonLink to={`/projects/${id}/quality`}>
                  See how much the labels agree
                </ButtonLink>
              )
            }
          >
            The labels were imported, or given to many tasks at once. This page is about work that
            people do task by task.
          </Empty>
        ) : (
          <Empty title="Nobody worked in this period" action={picker}>
            {periodInWords(period)}. Choose other days, or come back when somebody has labeled.
          </Empty>
        )}
        <TooAlike />
      </>
    );
  return (
    <>
      <Head
        people={people}
        by={by}
        onOpen={open}
        actions={
          <>
            {picker}
            {usable.length > 1 && (
              <Segmented
                aria-label="Measured by"
                value={by}
                onChange={(m) => set({ by: m === best ? null : m })}
                options={usable.map((m) => ({ value: m, label: MEASURES[m].name }))}
              />
            )}
          </>
        }
        chart={
          isTeam ? (
            <SpeedAndResult people={people} by={by} chosen={one("person")} onOpen={open} />
          ) : (
            <DailyColumns
              title="Labeled each day"
              days={days}
              series={[{ name: "Labeled", values: data.days.map((d) => d.submitted) }]}
            />
          )
        }
      />
      <TooAlike />
      <Section
        title="Everybody"
        actions={
          people.length > 8 && (
            <SearchInput
              data-find-person
              value={query}
              onChange={(q) => set({ q })}
              placeholder="Find a person"
            />
          )
        }
      >
        <SortBy
          sort={sort}
          onSort={onSort}
          options={columns
            .filter((c) => c.sortable)
            .map((c) => ({ value: c.id, label: String(c.header) }))}
        />
        <div className="-mx-3 max-xl:sm:overflow-x-auto max-xl:sm:pb-2">
          <DataTable
            label="People"
            className="sm:min-w-[58rem]"
            rows={rows}
            columns={columns}
            rowKey={(p) => p.user.id}
            sort={sort}
            onSort={onSort}
            current={one("person")}
            onOpen={(p) => open(p.user.id)}
            empty={
              <p className="py-10 text-center text-body text-ink-2">
                Nobody is called “{query}” here.
              </p>
            }
          />
        </div>
        <p className="mt-4 max-w-[80ch] text-caption text-ink-3">
          Work that was sent back and done again counts again. Usual time is the median of the last
          200 tasks. Agreement is with everybody who labeled the same tasks, over the whole project;
          {together.size > 0 &&
            " as all say is how often their answer is the one that everybody together gives, over the whole project;"}{" "}
          the other numbers are about these days. Gray numbers come from fewer than {ENOUGH} tasks
          and say little.
        </p>
      </Section>
      <PersonSheet
        person={people.find((p) => p.user.id === one("person"))}
        people={rows}
        days={days}
        period={period}
        onOpen={open}
        onClose={() => closePanel({ person: null, ...NO_PART })}
      />
    </>
  );
}

/** Two people whose work is nearly the same, which the table of everybody cannot show. */
function TooAlike() {
  const { id } = useProject();
  const { data } = useQuality();
  const found = tooAlike(data?.pairs ?? []);
  const { few, more } = useFew(found, 3);
  if (!found.length) return null;
  return (
    <Section
      title="Far more alike than others"
      description={`Any two people usually agree ${percent(found[0]!.usual)}. These may copy from each other, or be one person with two names. Compare their labels, and if so, have somebody else label their tasks.`}
    >
      <ul className="divide-y divide-line">
        {few.map(({ pair: p }) => (
          <li
            key={p.a.id + p.b.id}
            className="flex flex-wrap items-center gap-x-4 gap-y-1 py-2 text-small"
          >
            <span className="flex min-w-0 flex-1 items-center gap-2 font-[540] max-sm:basis-full">
              <Person user={p.a} /> <span className="font-normal text-ink-3">and</span>{" "}
              <Person user={p.b} />
            </span>
            <span className="num max-sm:flex-1">
              agree <strong className="font-[620]">{percent(p.agreement)}</strong> on{" "}
              {plural(p.item_count, "task")}
            </span>
            <ButtonLink size="sm" to={`/projects/${id}/quality?a=${p.a.id}&b=${p.b.id}`}>
              Compare
            </ButtonLink>
          </li>
        ))}
      </ul>
      {more}
    </Section>
  );
}

/** What the team can do, before anybody is looked at alone. */
function Head({
  people,
  by,
  onOpen,
  actions,
  chart,
}: {
  people: PersonStats[];
  by: Measure | null;
  onOpen: (id: string) => void;
  actions: React.ReactNode;
  chart: React.ReactNode;
}) {
  const sum = (key: "submitted" | "reviewed" | "active_ms") =>
    people.reduce((all, p) => all + p[key], 0);
  const [labeled, reviewed] = [sum("submitted"), sum("reviewed")];
  const results = by ? measured(people, by).map((p) => MEASURES[by].value(p)!) : [];
  const time = median(people.filter((p) => p.submitted >= ENOUGH).map((p) => p.median_task_ms));
  const noticed = fastAndWrong(people).slice(0, 3);
  const low = quantile(results, 0.25);
  const high = quantile(results, 0.75);
  const did = [
    labeled && `labeled ${plural(labeled, "task")}`,
    reviewed && `reviewed ${count(reviewed)}`,
  ]
    .filter(Boolean)
    .join(" and ");
  return (
    <Answer
      value={by ? percent(median(results)) : count(labeled || reviewed)}
      actions={actions}
      chart={chart}
    >
      {by ? (
        <p>
          {MEASURES[by].usually}
          {results.length >= 5 &&
            ` The middle half of the team is between ${percent(low)} and ${percent(high)}.`}
          {time !== null && ` A task usually takes ${duration(time)}.`}
        </p>
      ) : (
        <p>
          {labeled ? "tasks labeled" : "tasks reviewed"}. How good the work is shows after {ENOUGH}{" "}
          gold tasks, reviews, or tasks that others labeled too.
        </p>
      )}
      <p className="mt-2 text-body text-ink-2">
        {plural(people.length, "person", "people")} {did} in {duration(sum("active_ms"))}.
      </p>
      {noticed.map(({ person: p, others }) => (
        <p key={p.user.id} className="mt-2 text-body text-ink-2">
          <Named onClick={() => onOpen(p.user.id)}>{p.user.name}</Named> is faster than most (
          {duration(p.median_task_ms!)} for a task, others {duration(others)}) and less often right
          ({percent(p.gold_score)} on gold tasks).
        </p>
      ))}
    </Answer>
  );
}
