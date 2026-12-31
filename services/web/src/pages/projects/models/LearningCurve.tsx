/** How often a project's own model was right after each number of answers. */
import { count, percent } from "@/lib/format";
import { DOCKED, useMedia } from "@/lib/media";
import { Chart, Crosshair, Plot, path, ticksBetween } from "@/ui";
import { niceTicks } from "@/ui/chart/scale";
import { outlook, type Question, smooth } from "./learning";

export function LearningCurve({ q }: { q: Question }) {
  const isSmall = useMedia(DOCKED);
  const places = smooth(q.curve);
  const last = places.at(-1);
  if (!last) return null;
  const first = places[0]!.answers;
  const usual = q.compared ? q.usual_count / q.compared : 0;
  const bottom = Math.max(
    Math.floor(Math.min(usual, ...places.map((p) => p.share)) * 10 - 0.5) / 10,
    0,
  );
  const end = Math.max(last.answers, first + 1);
  const ticks = niceTicks(end, isSmall ? 4 : 5, true).filter((t) => t >= first && t <= end);
  return (
    <Chart
      title="Is more labeling still worth it?"
      note={outlook(places)}
      legend={[
        { name: "Right", mark: <span className="h-0.75 w-4 rounded-full bg-accent" /> },
        {
          name: "Always the most frequent answer",
          mark: <span className="w-4 border-ink-3 border-t-2 border-dotted" />,
        },
      ]}
      table={{
        head: ["Learned from", "Right", "Compared"],
        body: places.map((p) => [count(p.answers), percent(p.share), count(p.compared)]),
      }}
    >
      <Plot
        label={`Right about ${percent(places[0]!.share)} after ${count(first)} answers, and about ${percent(last.share)} after ${count(last.answers)}`}
        height={isSmall ? 220 : 320}
        x={{ domain: [first, end], ticks: ticks.map((at) => ({ at, name: count(at) })) }}
        y={{ domain: [bottom, 1], ticks: ticksBetween([bottom, 1], 5), format: (v) => percent(v) }}
        positions={places.map((p) => p.answers)}
        readout={(i) => ({
          title: `After ${count(places[i]!.answers)} answers`,
          rows: [
            {
              name: `right, of ${count(places[i]!.compared)} compared`,
              value: percent(places[i]!.share),
            },
          ],
        })}
      >
        {({ x, y, width, height, active }) => (
          <>
            {active !== null && <Crosshair x={x(places[active]!.answers)} height={height} />}
            <line
              x2={width}
              y1={y(usual)}
              y2={y(usual)}
              className="stroke-ink-3"
              strokeWidth={2}
              strokeLinecap="round"
              strokeDasharray="0 5"
            />
            <path
              d={path(places.map((p) => [x(p.answers), y(p.share)]))}
              fill="none"
              strokeWidth={3}
              strokeLinejoin="round"
              strokeLinecap="round"
              className="stroke-accent"
            />
            <circle cx={x(last.answers)} cy={y(last.share)} r={5} className="fill-accent" />
          </>
        )}
      </Plot>
      <p className="mt-1.5 text-center text-caption text-ink-3">Answers it had learned from</p>
    </Chart>
  );
}
