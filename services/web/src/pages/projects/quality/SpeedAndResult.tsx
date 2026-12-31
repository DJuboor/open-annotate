/** The whole team at one look: how long a task takes each of them, and how good the result is. */
import { cn } from "@/lib/cn";
import { duration, firstName, initials, percent } from "@/lib/format";
import { PHONE, useMedia } from "@/lib/media";
import { Avatar, Chart, niceTicks, Plot, ticksBetween } from "@/ui";
import type { PersonStats } from "./People";
import { MEASURES, type Measure, measured, quantile, sureRange } from "./words";

export function SpeedAndResult({
  people,
  by,
  chosen,
  onOpen,
}: {
  people: PersonStats[];
  by: Measure;
  /** Whose details are open. */
  chosen: string | null;
  onOpen: (id: string) => void;
}) {
  const isPhone = useMedia(PHONE);
  const { name, value, of } = MEASURES[by];
  const points = measured(people, by)
    .filter((p) => p.median_task_ms !== null)
    .map((p) => ({
      p,
      x: p.median_task_ms!,
      y: value(p)!,
      n: of(p),
      sure: sureRange(value(p)!, of(p)),
    }))
    .sort((a, b) => a.x - b.x);
  const slowest = Math.max(...points.map((q) => q.x)) * 1.12;
  // So many points say it together, and a line for each would hide them.
  const isDense = points.length > 24;
  const lowest = Math.min(...points.map((q) => (isDense ? q.y : q.sure[0])));
  const low = Math.max(0, Math.floor(lowest * 20 - 0.2) / 20);
  const [short, long] = [0.25, 0.75].map((q) =>
    quantile(
      points.map((r) => r.x),
      q,
    ),
  ) as [number, number];
  const [poor, good] = [0.25, 0.75].map((q) =>
    quantile(
      points.map((r) => r.y),
      q,
    ),
  ) as [number, number];
  // Times under two minutes are read in seconds.
  const unit = slowest < 120_000 ? 1000 : 60_000;
  const ticks = niceTicks(slowest / unit, isPhone ? 4 : 6, true).filter((t) => t * unit <= slowest);
  const showNames = !isPhone && points.length <= 12;
  return (
    <Chart
      title="Time for a task, and how good the result is"
      note={[
        points.length >= 5 && "The shaded field holds the middle half of the team.",
        !isDense && "A line shows how far a result may still move, after so few tasks.",
      ]
        .filter(Boolean)
        .join(" ")}
      table={{
        head: ["Person", "Usual time", name, "Tasks"],
        body: points.map((q) => [q.p.user.name, duration(q.x), percent(q.y), q.n]),
      }}
    >
      <Plot
        label={`Usual time and ${name.toLowerCase()} of each person`}
        height={isPhone ? 280 : 300}
        x={{
          domain: [0, slowest],
          ticks: ticks.map((t) => ({ at: t * unit, name: t ? duration(t * unit) : "0" })),
        }}
        y={{ domain: [low, 1], ticks: ticksBetween([low, 1], 4), format: (v) => percent(v) }}
        positions={[]}
        readout={() => ({ title: "", rows: [] })}
        overlay={({ x, y }) =>
          points.map((q) => {
            const said = `${q.p.user.name}: ${duration(q.x)} for a task, ${percent(q.y)} ${MEASURES[by].says}, ${q.n} tasks`;
            // A name goes to the left of its point where the right side has no room for it.
            const isLate = x(q.x) + 30 + q.p.user.name.length * 6.5 > x(slowest);
            const isChosen = q.p.user.id === chosen;
            return (
              <button
                key={q.p.user.id}
                type="button"
                title={said}
                aria-label={said}
                onClick={() => onOpen(q.p.user.id)}
                style={{ left: x(q.x), top: y(q.y) }}
                className={cn(
                  "group -translate-x-1/2 -translate-y-1/2 absolute grid place-items-center rounded-full hover:z-2",
                  "after:absolute after:-inset-1.5 after:rounded-full",
                  isChosen && "z-2",
                )}
              >
                {isDense ? (
                  <span className="size-3 rounded-full border-2 border-canvas bg-ink-3 group-hover:bg-ink" />
                ) : (
                  <span
                    className={cn(
                      "rounded-full outline-2 outline-canvas transition-[scale] group-hover:scale-112",
                      isChosen && "outline-accent",
                    )}
                  >
                    <Avatar name={q.p.user.name} size="md" isOnlyName={!q.p.user.has_account} />
                  </span>
                )}
                {showNames && (
                  <span
                    className={cn(
                      "absolute whitespace-nowrap text-caption text-ink-2 group-hover:text-ink",
                      isLate ? "right-9" : "left-9",
                    )}
                  >
                    {firstName(q.p.user.name)}
                  </span>
                )}
                {isDense && (
                  <span className="pointer-events-none absolute bottom-4 hidden whitespace-nowrap rounded-xs bg-raised px-1.5 text-caption shadow-pop group-hover:block">
                    {q.p.user.name || initials(q.p.user.email)}
                  </span>
                )}
              </button>
            );
          })
        }
      >
        {({ x, y }) => (
          <>
            {points.length >= 5 && (
              <rect
                x={x(short) - 6}
                y={y(good) - 6}
                width={x(long) - x(short) + 12}
                height={y(poor) - y(good) + 12}
                rx={14}
                className="fill-hover"
              />
            )}
            {!isDense &&
              points.map((q) => (
                <line
                  key={q.p.user.id}
                  x1={x(q.x)}
                  x2={x(q.x)}
                  y1={y(q.sure[0])}
                  y2={y(q.sure[1])}
                  strokeWidth={2}
                  strokeLinecap="round"
                  className="stroke-line-2"
                />
              ))}
          </>
        )}
      </Plot>
    </Chart>
  );
}
