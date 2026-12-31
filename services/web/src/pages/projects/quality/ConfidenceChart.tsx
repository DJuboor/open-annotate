/** How right and how complete a model is from each confidence on, with a line to drag. */
import { type PointerEvent, useRef } from "react";
import { cn } from "@/lib/cn";
import { percent } from "@/lib/format";
import { Chart, Crosshair, Plot, path } from "@/ui";
import { type Curve, scoresAt } from "./confidence";

const STEPS = Array.from({ length: 101 }, (_, i) => i / 100);
const RIGHT = <span className="h-1 w-3.5 rounded-full bg-accent" />;
const FOUND = <span className="h-1 w-3.5 rounded-full bg-ink-4" />;

export function ConfidenceChart({
  curve,
  value,
  isAnswers,
  onChange,
}: {
  curve: Curve;
  value: number;
  /** About answers to questions, and not about labels with a place. */
  isAnswers: boolean;
  onChange: (confidence: number) => void;
}) {
  const dragging = useRef(false);
  const points = STEPS.map((c) => scoresAt(curve, c));
  const at = (event: PointerEvent, width: number) => {
    const box = event.currentTarget.parentElement!.getBoundingClientRect();
    const share = (event.clientX - box.left) / width;
    return Math.round(Math.min(Math.max(share, 0), 1) * 100) / 100;
  };
  return (
    <Chart
      title="From which confidence on are suggestions good enough?"
      note={
        isAnswers
          ? "Drag the line. To the right fewer answers are left."
          : "Drag the line. To the right fewer suggestions are left."
      }
      legend={[
        { name: "Right (precision)", mark: RIGHT },
        { name: isAnswers ? "Of all questions" : "Found (recall)", mark: FOUND },
      ]}
      table={{
        head: ["Confidence", "Right", "Found", "Suggestions"],
        body: STEPS.filter((_, i) => i % 5 === 0).map((c) => {
          const s = scoresAt(curve, c);
          const left = curve.suggested[Math.round(c * 100)]!;
          return [c.toFixed(2), percent(s.precision), percent(s.recall), left];
        }),
      }}
    >
      <Plot
        label="Share of suggestions that are right, and of labels that are found, by confidence"
        height={240}
        x={{
          domain: [0, 1],
          ticks: [0, 0.2, 0.4, 0.6, 0.8, 1].map((c) => ({ at: c, name: String(c) })),
        }}
        y={{ domain: [0, 1], ticks: [0, 0.25, 0.5, 0.75, 1], format: (v) => percent(v) }}
        positions={STEPS}
        readout={(i) => ({
          title: `From ${STEPS[i]!.toFixed(2)} on`,
          rows: [
            { name: "right", value: percent(points[i]!.precision), mark: RIGHT },
            {
              name: isAnswers ? "of all questions" : "found",
              value: percent(points[i]!.recall),
              mark: FOUND,
            },
          ],
        })}
        overlay={({ x, width }) => (
          <div
            role="slider"
            tabIndex={0}
            aria-label="Confidence"
            aria-valuemin={0}
            aria-valuemax={1}
            aria-valuenow={value}
            className="-translate-x-1/2 absolute inset-y-0 flex w-6 cursor-ew-resize pointer-coarse:w-11 touch-none justify-center rounded-xs"
            style={{ left: x(value) }}
            onPointerDown={(e) => {
              e.currentTarget.setPointerCapture(e.pointerId);
              dragging.current = true;
            }}
            onPointerMove={(e) => dragging.current && onChange(at(e, width))}
            onPointerUp={() => {
              dragging.current = false;
            }}
            onPointerCancel={() => {
              dragging.current = false;
            }}
            onKeyDown={(e) => {
              const step = { ArrowLeft: -0.01, ArrowRight: 0.01, PageDown: -0.1, PageUp: 0.1 }[
                e.key
              ];
              if (!step) return;
              e.preventDefault();
              onChange(Math.round(Math.min(Math.max(value + step, 0), 1) * 100) / 100);
            }}
          >
            <span className="h-full w-0.5 bg-ink" />
            <span className="-top-1 absolute size-4.5 rounded-full border-2 border-canvas bg-ink" />
            <span
              className={cn(
                "num absolute top-full mt-0.5 rounded-xs bg-ink px-1.5 text-micro text-canvas",
                value < 0.04 && "translate-x-3",
              )}
            >
              {value.toFixed(2)}
            </span>
          </div>
        )}
      >
        {({ x, y, height, active }) => (
          <>
            {active !== null && <Crosshair x={x(STEPS[active]!)} height={height} />}
            {(["recall", "precision"] as const).map((key) => (
              <path
                key={key}
                d={path(points.map((p, i) => (p[key] === null ? null : [x(STEPS[i]!), y(p[key])])))}
                fill="none"
                strokeWidth={2.5}
                strokeLinejoin="round"
                className={key === "precision" ? "stroke-accent" : "stroke-ink-4"}
              />
            ))}
          </>
        )}
      </Plot>
    </Chart>
  );
}
