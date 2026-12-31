/** How many tasks are done at the end of each day, and when all of them may be. */
import { count, date, LOCALE, plural } from "@/lib/format";
import { Chart, Crosshair, everyNth, niceTicks, Plot, path } from "@/ui";
import { dayAfter, daysFrom, onward } from "./pace";

const short = new Intl.DateTimeFormat(LOCALE, { month: "short", day: "numeric" });
const named = (day: string): string => short.format(new Date(`${day}T12:00:00`));

export function DoneOverTime({
  days,
  done,
  review,
  total,
  doneOn,
  today,
}: {
  days: string[];
  /** For each day. */
  done: number[];
  /** Waiting for review now. */
  review: number;
  /** Everything that has to be done, without what was skipped. */
  total: number;
  /** The day of the forecast, if there is one. */
  doneOn: string | null;
  today: string;
}) {
  const last = days.length - 1;
  const now = done[last] ?? 0;
  const isCurrent = days[last] === today;
  const line =
    isCurrent && doneOn && now < total
      ? onward({ days: days.length, done: now, total, until: Math.max(daysFrom(today, doneOn), 1) })
      : null;
  const end = line?.last ?? last;
  const all = Array.from({ length: end + 1 }, (_, i) => dayAfter(days[0]!, i));
  const ticks = niceTicks(total, 4, true).filter((t) => t <= total);
  return (
    <Chart
      title="Done at the end of each day"
      table={{
        head: ["Day", "Done"],
        body: days.map((d, i) => [date(`${d}T12:00:00`), done[i]!]),
      }}
    >
      <Plot
        label={`${count(now)} of ${plural(total, "task")} done on the last day`}
        height={280}
        x={{
          domain: [0, Math.max(end, 1)],
          ticks: everyNth(all.length, 6).map((i) => ({ at: i, name: named(all[i]!) })),
        }}
        y={{ domain: [0, total * 1.1], ticks, format: count }}
        positions={all.map((_, i) => i)}
        readout={(i) =>
          i <= last
            ? {
                title: named(all[i]!),
                rows: [
                  { name: "done", value: count(done[i]!) },
                  { name: "not yet", value: count(Math.max(total - done[i]!, 0)) },
                ],
              }
            : {
                title: named(all[i]!),
                rows: [
                  {
                    name: "done, if the pace stays",
                    value: `about ${count(
                      line!.from + ((line!.to - line!.from) * (i - last)) / (end - last),
                    )}`,
                  },
                ],
              }
        }
      >
        {({ x, y, height, width, active }) => {
          const points = done.map((n, i): [number, number] => [x(i), y(n)]);
          return (
            <>
              <line x2={width} y1={y(total)} y2={y(total)} className="stroke-ink-4" />
              <text x={0} y={y(total) - 7} className="num fill-ink-2 font-[540] text-caption">
                {`All ${plural(total, "task")}`}
              </text>
              <path
                d={`${path(points)}L${x(last)} ${height}L${x(0)} ${height}Z`}
                className="fill-accent-soft"
              />
              {active !== null && <Crosshair x={x(active)} height={height} />}
              <path
                d={path(points)}
                fill="none"
                strokeWidth={2.5}
                strokeLinejoin="round"
                strokeLinecap="round"
                className="stroke-accent"
              />
              {line && (
                <path
                  d={path([
                    [x(last), y(line.from)],
                    [x(end), y(line.to)],
                  ])}
                  fill="none"
                  strokeWidth={2.5}
                  strokeLinecap="round"
                  strokeDasharray="1 7"
                  className="stroke-accent"
                />
              )}
              {isCurrent && review > 0 && (
                <line
                  x1={x(last)}
                  x2={x(last)}
                  y1={y(now)}
                  y2={y(Math.min(now + review, total))}
                  strokeWidth={5}
                  strokeLinecap="round"
                  className="stroke-accent/40"
                />
              )}
              <circle
                cx={x(last)}
                cy={y(now)}
                r={5}
                strokeWidth={2}
                className="fill-accent stroke-canvas"
              />
              <text
                x={x(last) - 10}
                // Inside of the area, where the line never goes, or above when there is hardly any.
                y={height - y(now) > 34 ? height - 12 : y(now) - 14}
                textAnchor="end"
                className="num fill-accent-ink font-[600] text-small"
              >
                {`${count(now)} done`}
              </text>
              {active !== null && active <= last && (
                <circle
                  cx={x(active)}
                  cy={y(done[active]!)}
                  r={4}
                  strokeWidth={2}
                  className="fill-accent stroke-canvas"
                />
              )}
            </>
          );
        }}
      </Plot>
    </Chart>
  );
}
