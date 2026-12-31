/** What happened on each day: columns for amounts, lines for shares and averages. */
import { cn } from "@/lib/cn";
import { count, LOCALE } from "@/lib/format";
import { Chart, Crosshair, Plot, type Scales } from "./Plot";
import { everyNth, niceTicks } from "./scale";

/** solid is finished work or the series the chart is about, pale work in review, quiet context. */
export type Look = "solid" | "pale" | "quiet";

export interface Series {
  name: string;
  /** One value for each day. null leaves a gap. */
  values: (number | null)[];
  look?: Look;
}

const short = new Intl.DateTimeFormat(LOCALE, { month: "short", day: "numeric" });
const long = new Intl.DateTimeFormat(LOCALE, {
  weekday: "short",
  month: "short",
  day: "numeric",
});
/** A date without a time belongs to the day it names, wherever somebody is. */
const dayOf = (day: string): Date => new Date(`${day}T12:00:00`);

const BACKGROUNDS: Record<Look, string> = {
  solid: "bg-accent",
  pale: "bg-accent/40",
  quiet: "bg-ink-4",
};
const LINES: Record<Look, string> = {
  solid: "stroke-accent",
  pale: "stroke-accent/40",
  quiet: "stroke-ink-4",
};
const FILLS: Record<Look, string> = {
  solid: "fill-accent",
  pale: "fill-accent/40",
  quiet: "fill-ink-4",
};

interface DailyProps {
  title: string;
  note?: string;
  /** Days without a gap, such as "2026-12-24". */
  days: string[];
  series: Series[];
  format?: (value: number) => string;
  height?: number;
  className?: string;
}

function Daily({
  form,
  days,
  series,
  format = count,
  height,
  max,
  mark,
  children,
  ...head
}: DailyProps & {
  form: string;
  max?: number;
  mark: (look: Look) => React.ReactNode;
  children: (scales: Scales) => React.ReactNode;
}) {
  const highest = max ?? 0;
  const ticks = niceTicks(highest, 4, format === count);
  const looks = series.map((s, i) => s.look ?? (i ? "quiet" : "solid"));
  const text = (value: number | null | undefined) => (value == null ? "–" : format(value));
  return (
    <Chart
      {...head}
      legend={
        series.length > 1
          ? series.map((s, i) => ({ name: s.name, mark: mark(looks[i]!) }))
          : undefined
      }
      table={{
        head: ["Day", ...series.map((s) => s.name)],
        body: days.map((d, i) => [long.format(dayOf(d)), ...series.map((s) => text(s.values[i]))]),
      }}
    >
      <Plot
        label={`${head.title}, ${form} for ${days.length} days`}
        height={height}
        x={{
          domain: [-0.5, days.length - 0.5],
          ticks: everyNth(days.length, 7).map((i) => ({
            at: i,
            name: short.format(dayOf(days[i]!)),
          })),
        }}
        y={{ domain: [0, ticks.at(-1)!], ticks, format }}
        positions={days.map((_, i) => i)}
        readout={(i) => ({
          title: long.format(dayOf(days[i]!)),
          rows: series.map((s, j) => ({
            name: s.name,
            value: text(s.values[i]),
            mark: series.length > 1 && mark(looks[j]!),
          })),
        })}
      >
        {children}
      </Plot>
    </Chart>
  );
}

/** Amounts for each day. Several series are stacked, the first one at the bottom. */
export function DailyColumns(props: DailyProps) {
  const { days, series } = props;
  const sums = days.map((_, i) => series.reduce((sum, s) => sum + (s.values[i] ?? 0), 0));
  const looks = series.map((s, i) => s.look ?? (i ? "quiet" : "solid"));
  return (
    <Daily
      {...props}
      form="columns"
      max={Math.max(...sums, 0)}
      mark={(look) => <span className={cn("size-2.5 shrink-0 rounded-[4px]", BACKGROUNDS[look])} />}
    >
      {({ x, y, height, active }) => {
        const slot = x(1) - x(0);
        const width = Math.min(24, Math.max(1, slot - (slot > 5 ? 2 : 0.5)));
        return (
          <>
            {days.map((day, i) => {
              let below = 0;
              const top = series.findLastIndex((s) => (s.values[i] ?? 0) > 0);
              return (
                <g
                  key={day}
                  opacity={active === null || active === i ? 1 : 0.4}
                  className="transition-opacity"
                >
                  {series.map((s, j) => {
                    const value = s.values[i] ?? 0;
                    if (value <= 0) return null;
                    const from = y(below);
                    below += value;
                    // Two pixels of the background separate what is stacked.
                    const size = Math.max(from - y(below) - (j < top ? 2 : 0), 1);
                    return (
                      <path
                        key={s.name}
                        d={column(x(i) - width / 2, from - size, width, size, j === top ? 6 : 0)}
                        className={FILLS[looks[j]!]}
                      />
                    );
                  })}
                </g>
              );
            })}
            <line x2={x(days.length - 0.5)} y1={height} y2={height} className="stroke-line-2" />
          </>
        );
      }}
    </Daily>
  );
}

/** A column with a round top that stands square on what is below it. */
function column(x: number, y: number, width: number, height: number, radius: number): string {
  const r = Math.min(radius, width / 2, height);
  return `M${x} ${y + height}V${y + r}q0 ${-r} ${r} ${-r}h${width - 2 * r}q${r} 0 ${r} ${r}V${y + height}Z`;
}

/** Shares and averages for each day. Days without a value leave a gap. */
export function DailyLines({ max, ...props }: DailyProps & { max?: number }) {
  const { series } = props;
  const looks = series.map((s, i) => s.look ?? (i ? "quiet" : "solid"));
  const highest = max ?? Math.max(...series.flatMap((s) => s.values.map((v) => v ?? 0)), 0);
  return (
    <Daily
      {...props}
      form="lines"
      max={highest}
      mark={(look) => <span className={cn("h-1 w-3.5 shrink-0 rounded-full", BACKGROUNDS[look])} />}
    >
      {({ x, y, height, active }) => (
        <>
          {active !== null && <Crosshair x={x(active)} height={height} />}
          {series
            .map((s, i) => ({ ...s, look: looks[i]! }))
            .toReversed()
            .map((s) => (
              <g key={s.name}>
                <path
                  d={path(s.values.map((v, i) => (v === null ? null : [x(i), y(v)])))}
                  fill="none"
                  strokeWidth={2.5}
                  strokeLinejoin="round"
                  strokeLinecap="round"
                  className={LINES[s.look]}
                />
                {s.values.map((v, i) => {
                  const alone = v !== null && s.values[i - 1] == null && s.values[i + 1] == null;
                  if (v === null || !(alone || active === i)) return null;
                  return (
                    <circle
                      key={i}
                      cx={x(i)}
                      cy={y(v)}
                      r={active === i ? 4 : 2.5}
                      strokeWidth={active === i ? 2 : 0}
                      className={cn("stroke-canvas", FILLS[s.look])}
                    />
                  );
                })}
              </g>
            ))}
        </>
      )}
    </Daily>
  );
}

/** A line through points, with a gap where one is missing. */
export function path(points: ([number, number] | null)[]): string {
  let pen = "M";
  let drawn = "";
  for (const p of points) {
    if (p) drawn += `${pen}${p[0].toFixed(1)} ${p[1].toFixed(1)}`;
    pen = p ? "L" : "M";
  }
  return drawn;
}

/** A few weeks at a glance inside a row of a table. */
export function Spark({ values, label }: { values: number[]; label: string }) {
  const most = Math.max(...values, 1);
  return (
    <svg
      role="img"
      aria-label={label}
      viewBox={`0 0 ${values.length * 4} 20`}
      width={values.length * 4}
      height={20}
    >
      {values.map((v, i) => {
        const size = v > 0 ? Math.max((v / most) * 20, 1.5) : 0.75;
        return (
          <rect
            key={i}
            x={i * 4}
            y={20 - size}
            width={3}
            rx={1}
            height={size}
            className={v > 0 ? "fill-accent" : "fill-line-2"}
          />
        );
      })}
    </svg>
  );
}
