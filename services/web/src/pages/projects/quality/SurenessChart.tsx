/** Whether a model that says it is 80% sure is right 80% of the time. */
import { count, percent, plural } from "@/lib/format";
import { Chart, Plot } from "@/ui";
import { bySureness, type Curve, modesty } from "./confidence";

const CLOSE = 0.05;
/** From how many suggestions on the comparison says something. */
const SEVERAL = 50;

export function SurenessChart({ curve }: { curve: Curve }) {
  const steps = bySureness(curve);
  if (steps.length < 2) return null; // always the same confidence says nothing
  const gap = modesty(steps);
  const total = steps.reduce((all, s) => all + s.count, 0);
  const verdict =
    total < SEVERAL
      ? `From only ${plural(total, "suggestion")}, too few to say much.`
      : Math.abs(gap) < CLOSE
        ? "It is about as sure as it is right, so its confidence can be trusted."
        : gap < 0
          ? "It is more sure than it is right. Do not read its confidence as a chance of being right."
          : "It is right more often than it is sure.";
  const range = (s: { from: number; to: number }) => `${percent(s.from)} to ${percent(s.to)} sure`;
  return (
    <Chart
      title="How often it is right when it is that sure"
      note={verdict}
      table={{
        head: ["Confidence", "Right", "Suggestions"],
        body: steps.map((s) => [range(s), percent(s.right), count(s.count)]),
      }}
    >
      <Plot
        label="Share of suggestions that are right, by how sure the model was"
        height={260}
        x={{
          domain: [0, 1],
          ticks: [0, 0.2, 0.4, 0.6, 0.8, 1].map((at) => ({ at, name: percent(at) })),
        }}
        y={{ domain: [0, 1], ticks: [0, 0.25, 0.5, 0.75, 1], format: (v) => percent(v) }}
        positions={steps.map((s) => (s.from + s.to) / 2)}
        readout={(i) => ({
          title: range(steps[i]!),
          rows: [
            { name: "right", value: percent(steps[i]!.right) },
            { name: "", value: plural(steps[i]!.count, "suggestion") },
          ],
        })}
      >
        {({ x, y, active }) => (
          <>
            {steps.map((s, i) => (
              <rect
                key={s.from}
                x={x(s.from) + 2}
                width={x(s.to) - x(s.from) - 4}
                y={y(s.right)}
                height={Math.max(y(0) - y(s.right), 1)}
                rx={4}
                // Few suggestions say little, so their column is pale.
                opacity={active === null || active === i ? (s.count < 10 ? 0.45 : 1) : 0.3}
                className="fill-accent transition-opacity"
              />
            ))}
            {/* Dots with a rim, so that they can be seen on the columns too. */}
            {[
              { width: 6, color: "stroke-canvas" },
              { width: 3, color: "stroke-ink-2" },
            ].map(({ width, color }) => (
              <line
                key={width}
                x1={x(0)}
                y1={y(0)}
                x2={x(1)}
                y2={y(1)}
                strokeWidth={width}
                strokeDasharray="0 9"
                strokeLinecap="round"
                className={color}
              />
            ))}
            <text x={x(0.02)} y={y(0.9)} className="fill-ink-2 text-caption">
              Dots: as sure as it is right
            </text>
          </>
        )}
      </Plot>
    </Chart>
  );
}
