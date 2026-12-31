import type { Schemas } from "@/api/client";
import { count, date, duration, percent, plural } from "@/lib/format";
import { dayHere, usePeriod } from "@/lib/period";
import { useProject } from "@/shell/project";
import { DailyColumns, DownloadLink, LoadError, PeriodPicker, Section, StateBar } from "@/ui";
import { tasksAt } from "../parts";
import { paceInWords } from "../workflow";
import { DoneOverTime } from "./DoneOverTime";
import { useStats } from "./People";
import { Answer, NamedLink, Rows } from "./shared";
import { timeOf } from "./words";

type Stats = Schemas["ProjectStats"];

export default function Progress() {
  const { id } = useProject();
  const period = usePeriod();
  const { data, error, refetch } = useStats(period.since, period.until);
  if (error && !data) return <LoadError error={error} retry={refetch} />;
  if (!data) return <Rows />;
  const days = data.days.map((d) => d.day);
  const reviewed = days.map((_, i) =>
    data.people.reduce((sum, p) => sum + (p.reviewed_by_day[i] ?? 0), 0),
  );
  const time = timeOf(data.days.map((d) => d.active_ms));
  const { since, until } = period;
  const { done = 0, review = 0, todo = 0, total = 0 } = data.progress;
  return (
    <>
      <Answer
        value={percent(total ? done / total : 0)}
        actions={
          <>
            <PeriodPicker value={period} onChange={period.set} />
            <DownloadLink path={`/projects/${id}/stats.csv`} query={{ since, until }}>
              Hours as CSV
            </DownloadLink>
          </>
        }
        chart={
          total > 0 &&
          days.length > 1 &&
          data.done_by_day.some(Boolean) && (
            <DoneOverTime
              days={days}
              done={data.done_by_day}
              review={review}
              total={done + review + todo}
              doneOn={data.forecast.done_on}
              today={dayHere()}
            />
          )
        }
      >
        <Summary data={data} />
      </Answer>
      {data.days.some((d) => d.submitted || d.completed || d.active_ms) && (
        <Section title="Each day">
          <div className="grid gap-x-12 gap-y-10 lg:grid-cols-3">
            <DailyColumns
              title="Finished"
              note={`${plural(sum(data, "completed"), "task")} got final labels`}
              days={days}
              height={170}
              series={[{ name: "Finished", values: data.days.map((d) => d.completed) }]}
            />
            <DailyColumns
              title="Labeled and reviewed"
              note={`${count(sum(data, "submitted"))} labeled, ${count(reviewed.reduce((a, b) => a + b, 0))} reviewed. Each person counts`}
              days={days}
              height={170}
              series={[
                { name: "Labeled", values: data.days.map((d) => d.submitted) },
                { name: "Reviewed", values: reviewed, look: "pale" },
              ]}
            />
            <DailyColumns
              title={time.unit}
              note={`${duration(sum(data, "active_ms"))} of active work, without breaks`}
              days={days}
              height={170}
              series={[{ name: time.unit, values: time.values }]}
              format={time.format}
            />
          </div>
        </Section>
      )}
    </>
  );
}

const sum = (data: Stats, key: "completed" | "submitted" | "active_ms"): number =>
  data.days.reduce((total, d) => total + d[key], 0);

function Summary({ data }: { data: Stats }) {
  const { id } = useProject();
  const { done = 0, review = 0, todo = 0, skipped = 0, total = 0 } = data.progress;
  const f = data.forecast;
  const link = (state: string, text: string) => (
    <NamedLink to={tasksAt(id, { state })}>{text}</NamedLink>
  );
  if (!total) return <p>done, because there is no task yet.</p>;
  return (
    <>
      <p>
        done: {link("done", `${count(done)} of ${plural(total, "task")}`)}
        {review > 0 && (
          <>, {link("review", plural(review, "waits for review", "wait for review"))}</>
        )}
        {todo > 0 && <>, {link("todo", plural(todo, "is to label", "are to label"))}</>}
        {skipped > 0 && <>, {link("skipped", plural(skipped, "was skipped", "were skipped"))}</>}.
      </p>
      <StateBar progress={{ total, done, review, skipped }} className="mt-4 max-w-md" />
      {f.done_on && (
        <p className="mt-4 text-body text-ink-2">
          {paceInWords(f.per_day)}. If that goes on, the rest is done around{" "}
          {date(`${f.done_on}T12:00:00`)}.
        </p>
      )}
    </>
  );
}
