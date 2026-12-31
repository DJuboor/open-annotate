/** What everybody did in a period, across projects: for invoices, payroll and planning. */
import { Download, Lock, X } from "lucide-react";
import { type ReactNode, useEffect } from "react";
import { useNavigate } from "react-router";
import { api, type Schemas } from "@/api/client";
import { useAddress } from "@/lib/address";
import { count, duration, percent, plural } from "@/lib/format";
import { type Period, usePeriod } from "@/lib/period";
import { NO_TEAM } from "@/pages/members/teams";
import { Share } from "@/pages/projects/quality/People";
import { Answer, Rows, SortBy, useSorted } from "@/pages/projects/quality/shared";
import { timeOf, workTime } from "@/pages/projects/quality/words";
import { useCan, useOrg } from "@/shell/me";
import {
  Button,
  type Column,
  DailyColumns,
  DataTable,
  DownloadLink,
  Empty,
  LoadError,
  Page,
  PeriodPicker,
  Person,
  Popover,
  periodInWords,
  Section,
  Segmented,
} from "@/ui";
import { DayStrip } from "./DayStrip";
import { comparedPace } from "./pace";

type Report = Schemas["WorkReport"];
type ProjectWork = Schemas["ProjectWork"];
type PersonWork = Schemas["PersonWork"];
type TeamWork = Schemas["TeamWork"];

export default function Reports() {
  const allowed = useCan("analytics.read");
  return (
    <Page title="Reports">
      {allowed ? (
        <Work />
      ) : (
        <Empty icon={Lock} title="Your role does not open this page">
          It shows the work and the hours of everybody. An owner can give you access.
        </Empty>
      )}
    </Page>
  );
}

function Work() {
  const org = useOrg();
  // In the first days of a month people want to know about the one that ended.
  const period = usePeriod(new Date().getDate() <= 5 ? "last-month" : "this-month");
  const { one, set } = useAddress();
  const { since, until } = period;
  // The address always says which period it is, so that it is the same in a month.
  const { preset, set: setPeriod } = period;
  const isSaid = one("period") !== null || !preset;
  useEffect(() => {
    if (!isSaid) setPeriod(period);
  }, [isSaid, setPeriod, period]);
  const [project, person, team] = [one("project"), one("person"), one("team")];
  const asked = {
    since,
    until,
    project_id: project ?? undefined,
    user_id: person ?? undefined,
    team: team === NO_TEAM ? "" : (team ?? undefined),
  };
  const { data, error, refetch } = api.useQuery(
    "get",
    "/orgs/{org_id}/report",
    {
      params: {
        path: { org_id: org.id },
        query: asked,
      },
    },
    { placeholderData: (before) => before },
  );
  if (error && !data) return <LoadError error={error} retry={refetch} />;
  if (!data) return <Rows />;
  const time = timeOf(data.days.map((d) => d.active_ms));
  const chosen = {
    project: project && (data.projects.find((p) => p.id === project)?.name ?? "One project"),
    person: person && (data.people.find((p) => p.user.id === person)?.user.name ?? "One person"),
    team: team === NO_TEAM ? "people without a team" : team,
  };
  const controls = (
    <>
      <span className="contents print:hidden">
        <PeriodPicker value={period} onChange={period.set} />
        {data.people.length > 0 && (
          <Popover
            className="flex w-80 flex-col items-start gap-1 p-1.5"
            trigger={
              <Button size="sm" icon={Download}>
                Download CSV
              </Button>
            }
          >
            {(
              [
                ["people", "A row for each person"],
                ["days", "A row for each person, day and project"],
              ] as const
            ).map(([rows, label]) => (
              <DownloadLink
                key={rows}
                variant="ghost"
                path={`/orgs/${org.id}/report.csv`}
                query={{ ...asked, rows }}
              >
                {label}
              </DownloadLink>
            ))}
          </Popover>
        )}
      </span>
      {chosen.project && <Only onClear={() => set({ project: null })}>{chosen.project}</Only>}
      {chosen.team && <Only onClear={() => set({ team: null })}>{chosen.team}</Only>}
      {chosen.person && <Only onClear={() => set({ person: null })}>{chosen.person}</Only>}
    </>
  );
  const isNarrow = period.preset !== "this-year" || !!project || !!person || !!team;
  if (!data.people.length)
    return (
      <>
        <div className="flex flex-wrap items-center gap-2.5">{controls}</div>
        <Empty
          title={`Nobody labeled here ${inWords(period)}`}
          action={
            isNarrow && (
              <Button
                onClick={() =>
                  set({
                    period: "this-year",
                    since: null,
                    until: null,
                    project: null,
                    person: null,
                    team: null,
                  })
                }
              >
                Show this year
              </Button>
            )
          }
        >
          Hours and tasks are counted when people label or review. Labels that came with an import
          are nobody's work.
        </Empty>
      </>
    );
  return (
    <>
      <Answer
        value={
          <span className="text-[0.82em]">
            {workTime(data.projects.reduce((all, p) => all + p.active_ms, 0))}
          </span>
        }
        actions={controls}
        chart={
          <DailyColumns
            title={`${time.unit} each day`}
            days={data.days.map((d) => d.day)}
            height={240}
            series={[{ name: time.unit, values: time.values }]}
            format={time.format}
          />
        }
      >
        <Summary data={data} period={period} />
      </Answer>
      {!person && <People data={data} canGroup={!team && data.teams.length > 0} />}
      <Projects data={data} period={period} person={person} />
      <p className="mt-6 max-w-[80ch] text-caption text-ink-3">
        Hours are the time somebody was active in a task, without breaks. Work that was sent back
        and done again counts again. Work that somebody takes back is subtracted on the day they
        take it back, so earlier days stay as they were reported. A day is the one that it was where
        they sat. Done and agreement are about the whole project as it is now. Time per task is the
        time somebody labeled, divided by their tasks. Beside it stands how that compares with
        everybody on as many tasks of the same projects, when it is clearly more or less.
        {data.teams.length > 0 &&
          " Hours stay with the team somebody was in when they worked. What they did in none counts for the team they are in now."}
      </p>
    </>
  );
}

function Only({ children, onClear }: { children: ReactNode; onClear: () => void }) {
  return (
    <button
      type="button"
      onClick={onClear}
      className="flex h-8.5 max-w-full items-center gap-1.5 rounded-full bg-accent-soft px-3.5 font-[560] text-accent-ink text-small hover:brightness-97 pointer-coarse:h-10"
    >
      <span className="truncate">Only {children}</span>
      <X className="size-4 shrink-0" aria-label="Show all" />
    </button>
  );
}

function Summary({ data, period }: { data: Report; period: Period }) {
  const sum = (key: "submitted" | "reviewed" | "completed") =>
    data.projects.reduce((all, p) => all + p[key], 0);
  const did = [
    [sum("submitted"), "labeled"] as const,
    [sum("reviewed"), "reviewed"] as const,
    [sum("completed"), "finished"] as const,
  ].filter(([n]) => n > 0);
  return (
    <>
      <p>
        of work by {plural(data.people.length, "person", "people")} on{" "}
        {plural(data.projects.length, "project")}.
      </p>
      <p className="mt-1 text-body text-ink-2">
        {periodInWords(period)}
        {did.length > 0 && `: ${did.map(([n, what]) => `${count(n)} tasks ${what}`).join(", ")}`}.
      </p>
    </>
  );
}

/** The period inside a sentence: "last month", "in the last 30 days". */
function inWords(period: Period): string {
  const words = periodInWords(period);
  if (!period.preset) return `from ${words}`;
  return /\d/.test(words) ? `in the ${words.toLowerCase()}` : words.toLowerCase();
}

const amount = (value: number) => (value ? count(value) : <span className="text-ink-3">–</span>);

/** The columns that projects and people share. */
function workColumns<T extends ProjectWork | PersonWork | TeamWork>(
  rows: T[],
  days: string[],
): Column<T>[] {
  // One scale for all rows, so that they can be compared.
  const most = Math.max(...rows.flatMap((w) => w.active_ms_by_day), 0);
  const number = (
    id: string,
    header: string,
    cell: (w: T) => ReactNode,
    phone?: Column<T>["phone"],
  ): Column<T> => ({
    phone,
    id,
    header,
    width: "minmax(5rem,0.6fr)",
    align: "right",
    sortable: true,
    cell,
  });
  return [
    number("hours", "Time", (w) => (w.active_ms ? workTime(w.active_ms) : amount(0)), "aside"),
    number("labeled", "Labeled", (w) => amount(w.submitted)),
    number("reviewed", "Reviewed", (w) => amount(w.reviewed)),
    {
      id: "activity",
      header: "Each day",
      width: "minmax(9rem,2.4fr)",
      phone: "bare",
      cell: (w) => <DayStrip values={w.active_ms_by_day} days={days} most={most} />,
    },
  ];
}
const ORDERS = [
  { value: "hours", label: "Time" },
  { value: "labeled", label: "Labeled" },
  { value: "reviewed", label: "Reviewed" },
  { value: "name", label: "Name" },
];
const getters = {
  hours: (w: ProjectWork | PersonWork | TeamWork) => w.active_ms,
  labeled: (w: ProjectWork | PersonWork | TeamWork) => w.submitted,
  reviewed: (w: ProjectWork | PersonWork | TeamWork) => w.reviewed,
};

const share = (p: ProjectWork) => (p.total ? p.done / p.total : 0);

function Projects({
  data,
  period,
  person,
}: {
  data: Report;
  period: Period;
  person: string | null;
}) {
  const { set, one } = useAddress();
  const go = useNavigate();
  const { rows, sort, onSort } = useSorted<ProjectWork>(
    data.projects,
    {
      ...getters,
      name: (p) => p.name,
      people: (p) => p.people,
      finished: (p) => p.completed,
      done: share,
      agreement: (p) => p.agreement ?? -1,
    },
    { column: "hours", descending: true },
    "projects",
  );
  // Of one person or one project, the next question is how good that work was.
  const quality = (p: ProjectWork) =>
    `/projects/${p.id}/quality/people?${new URLSearchParams({
      since: period.since,
      until: period.until,
      ...(person ? { person } : {}),
    })}`;
  const deep = !!person || one("project") !== null;
  const [time, labeled, reviewed, activity] = workColumns<ProjectWork>(
    data.projects,
    data.days.map((d) => d.day),
  );
  return (
    <Section
      title="Projects"
      description={
        deep ? "Open one to see how good the work was." : "Open one to see only the work on it."
      }
    >
      <SortBy
        sort={sort}
        onSort={onSort}
        options={[
          ...ORDERS,
          { value: "done", label: "Done" },
          { value: "agreement", label: "Agreement" },
        ]}
      />
      <div className="-mx-3 max-xl:sm:overflow-x-auto print:mx-0 print:overflow-visible">
        <DataTable
          label="Projects"
          className="sm:min-w-[70rem] print:min-w-0"
          rows={rows}
          columns={[
            {
              id: "name",
              header: "Project",
              width: "minmax(8rem,2fr)",
              sortable: true,
              cell: (p) => (
                <span className="truncate">
                  {p.name}
                  {p.is_deleted && <span className="text-ink-3"> (in the trash)</span>}
                </span>
              ),
            },
            {
              id: "done",
              header: "Done",
              width: "minmax(4rem,0.5fr)",
              align: "right",
              sortable: true,
              cell: (p) => percent(share(p)),
            },
            {
              id: "agreement",
              header: "Agreement",
              width: "minmax(5.5rem,0.6fr)",
              align: "right",
              sortable: true,
              cell: (p) => (p.agreement === null ? amount(0) : percent(p.agreement)),
            },
            time!,
            labeled!,
            reviewed!,
            {
              id: "finished",
              header: "Finished",
              width: "minmax(5rem,0.6fr)",
              align: "right",
              sortable: true,
              cell: (p) => amount(p.completed),
            },
            {
              id: "people",
              header: "People",
              width: "minmax(4.5rem,0.5fr)",
              align: "right",
              sortable: true,
              cell: (p) => count(p.people),
            },
            activity!,
          ]}
          rowKey={(p) => p.id}
          sort={sort}
          onSort={onSort}
          onOpen={(p) => (deep && !p.is_deleted ? go(quality(p)) : set({ project: p.id }))}
        />
      </div>
    </Section>
  );
}

/** What each person did, or each team. */
function People({ data, canGroup }: { data: Report; canGroup: boolean }) {
  const { one, set } = useAddress();
  const byTeam = canGroup && one("by") === "teams";
  const days = data.days.map((d) => d.day);
  return (
    <Section
      title={byTeam ? "Teams" : "People"}
      description={
        byTeam ? "Open one to see only the work of its people." : "Open one to see only their work."
      }
      actions={
        canGroup && (
          <Segmented
            aria-label="Rows"
            value={byTeam ? "teams" : "people"}
            onChange={(by) => set({ by: by === "teams" ? by : null })}
            options={[
              { value: "people", label: "People" },
              { value: "teams", label: "Teams" },
            ]}
          />
        )
      }
    >
      {byTeam ? (
        <PeopleTable
          key="teams"
          work={data.teams}
          days={days}
          label="Teams"
          header="Team"
          nameOf={(t) => t.team ?? ""}
          cell={(t) => (
            <span className="min-w-0">
              <span className="block truncate">{t.team ?? "No team"}</span>
              <span className="block font-normal text-ink-3 text-small">
                {plural(t.people, "person", "people")}
              </span>
            </span>
          )}
          onOpen={(t) => set({ team: t.team ?? NO_TEAM })}
        />
      ) : (
        <PeopleTable
          key="people"
          work={data.people}
          days={days}
          label="People"
          header="Person"
          nameOf={(p) => p.user.name}
          cell={(p) => <Person user={p.user} size="md" />}
          onOpen={(p) => set({ person: p.user.id })}
        />
      )}
    </Section>
  );
}

function PeopleTable<T extends PersonWork | TeamWork>({
  work,
  days,
  label,
  header,
  nameOf,
  cell,
  onOpen,
}: {
  work: T[];
  days: string[];
  label: string;
  header: string;
  nameOf: (row: T) => string;
  cell: (row: T) => ReactNode;
  onOpen: (row: T) => void;
}) {
  const { rows, sort, onSort } = useSorted<T>(
    work,
    {
      ...getters,
      name: nameOf,
      projects: (p) => p.projects,
      each: (p) => p.task_ms,
      accepted: (p) => p.accepted_first_time,
    },
    { column: "hours", descending: true },
    "people",
  );
  const [time, labeled, reviewed, activity] = workColumns<T>(work, days);
  return (
    <>
      <SortBy
        sort={sort}
        onSort={onSort}
        options={[
          ...ORDERS,
          { value: "each", label: "Time per task" },
          { value: "accepted", label: "Accepted at once" },
        ]}
      />
      <div className="-mx-3 max-xl:sm:overflow-x-auto print:mx-0 print:overflow-visible">
        <DataTable
          label={label}
          className="sm:min-w-[72rem] print:min-w-0"
          rows={rows}
          columns={[
            {
              id: "name",
              header,
              width: "minmax(12rem,2fr)",
              sortable: true,
              cell,
            },
            time!,
            labeled!,
            reviewed!,
            {
              id: "each",
              header: "Time per task",
              width: "minmax(7rem,0.7fr)",
              align: "right",
              sortable: true,
              cell: (p) =>
                p.task_ms ? (
                  <span className="sm:text-right">
                    {duration(p.task_ms)}
                    <span className="block text-ink-3 text-small max-sm:ml-1.5 max-sm:inline">
                      {comparedPace(p)}
                    </span>
                  </span>
                ) : (
                  amount(0)
                ),
            },
            {
              id: "accepted",
              header: "Accepted at once",
              width: "minmax(8.5rem,0.7fr)",
              align: "right",
              sortable: true,
              cell: (p) => <Share value={p.accepted_first_time} of={p.decided_count} />,
            },
            {
              id: "projects",
              header: "Projects",
              width: "minmax(5rem,0.6fr)",
              align: "right",
              sortable: true,
              cell: (p) => count(p.projects),
            },
            activity!,
          ]}
          rowKey={(p) => ("user" in p ? p.user.id : (p.team ?? ""))}
          sort={sort}
          onSort={onSort}
          onOpen={onOpen}
        />
      </div>
    </>
  );
}
