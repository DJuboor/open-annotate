/** How often a model is right against how much it finishes, with a handle to choose the point. */
import { ChevronLeft, ChevronRight } from "lucide-react";
import { type KeyboardEvent, type PointerEvent, useRef } from "react";
import { count, percent } from "@/lib/format";
import { DOCKED, useMedia } from "@/lib/media";
import { Chart, linear, nearest, Plot, type Scales, ticksBetween } from "@/ui";
import { atLeast, ofHundred, type Point, sure } from "./words";

export function Curve({
  points,
  goal,
  people,
  at,
  onMove,
}: {
  /** From high thresholds to low ones, so from little work to much. */
  points: Point[];
  goal: number;
  /** How often people agree with each other, when that is known. */
  people?: number;
  at: number;
  onMove: (index: number) => void;
}) {
  const isSmall = useMedia(DOCKED);
  const lowest = Math.min(...points.map((p) => p.low), goal, people ?? 1);
  const bottom = Math.max(Math.floor(lowest * 10 - 0.2) / 10, 0);
  const share = (p: Point) => p.agreed / p.compared;
  const chosen = points.slice(0, at + 1);
  return (
    <Chart
      title="How sure must it be?"
      note="Drag to the right and it finishes more, but is wrong more often"
      legend={[
        { name: "Right", mark: <span className="h-0.75 w-4 rounded-full bg-accent" /> },
        { name: "Likely range", mark: <span className="h-2.5 w-4 rounded-[3px] bg-pressed" /> },
        { name: "Goal", mark: <span className="w-4 border-ink-3 border-t-2 border-dotted" /> },
        ...(people === undefined
          ? []
          : [
              {
                name: `People with each other, ${percent(people)}`,
                mark: <span className="w-4 border-ink-2 border-t-2 border-dashed" />,
              },
            ]),
      ]}
      table={{
        head: ["Sure of at least", "Finishes", "Compared", "Same answers", "At least", "At most"],
        body: points.map((p) => [
          sure(p.threshold),
          percent(p.share),
          count(p.compared),
          percent(share(p), 1),
          percent(p.low, 1),
          percent(p.high, 1),
        ]),
      }}
    >
      <Plot
        label={`People agree with the model on ${percent(share(points[0]!))} of the items it is surest of, and on ${percent(share(points.at(-1)!))} of all it answered`}
        height={isSmall ? 250 : 380}
        x={{
          domain: [0, 1],
          ticks: [0, 0.25, 0.5, 0.75, 1].map((v) => ({ at: v, name: `${v * 100}%` })),
        }}
        y={{ domain: [bottom, 1], ticks: ticksBetween([bottom, 1], 5), format: (v) => percent(v) }}
        positions={points.map((p) => p.share)}
        readout={(i) => {
          const p = points[i]!;
          return {
            title: `When it is at least ${sure(p.threshold)} sure`,
            rows: [
              { name: "of the items finished", value: percent(p.share) },
              { name: `same answers, at least ${percent(p.low, 1)}`, value: percent(share(p), 1) },
            ],
          };
        }}
        overlay={(scales) => <Handle {...{ points, at, onMove, scales }} />}
      >
        {({ x, y, width, height }) => {
          const line = (some: Point[]) => some.map((p) => `${x(p.share)},${y(share(p))}`);
          const first = x(points[0]!.share);
          return (
            <>
              <path
                className="fill-pressed"
                d={`M${points.map((p) => `${x(p.share)},${y(p.high)}`).join("L")}L${points
                  .toReversed()
                  .map((p) => `${x(p.share)},${y(p.low)}`)
                  .join("L")}Z`}
              />
              <path
                className="fill-accent/16"
                d={`M0,${height}L0,${y(share(points[0]!))}L${line(chosen).join("L")}L${x(points[at]!.share)},${height}Z`}
              />
              <line
                x2={width}
                y1={y(goal)}
                y2={y(goal)}
                className="stroke-ink-3"
                strokeWidth={2}
                strokeLinecap="round"
                strokeDasharray="0 5"
              />
              {people !== undefined && (
                <line
                  x2={width}
                  y1={y(people)}
                  y2={y(people)}
                  className="stroke-ink-2"
                  strokeWidth={2}
                  strokeDasharray="7 5"
                />
              )}
              <polyline
                fill="none"
                strokeWidth={3}
                strokeLinejoin="round"
                strokeLinecap="round"
                className="stroke-ink-4"
                points={line(points.slice(at)).join(" ")}
              />
              <polyline
                fill="none"
                strokeWidth={3}
                strokeLinejoin="round"
                strokeLinecap="round"
                className="stroke-accent"
                points={[
                  `0,${y(share(points[0]!))}`,
                  `${first},${y(share(points[0]!))}`,
                  ...line(chosen),
                ].join(" ")}
              />
            </>
          );
        }}
      </Plot>
      <p className="mt-1.5 text-center text-caption text-ink-3">Share of the items it finishes</p>
    </Chart>
  );
}

function Handle({
  points,
  at,
  onMove,
  scales,
}: {
  points: Point[];
  at: number;
  onMove: (index: number) => void;
  scales: Scales;
}) {
  const slider = useRef<HTMLDivElement>(null);
  const p = points[at]!;
  const last = points.length - 1;
  const shares = points.map((q) => q.share);
  // The whole chart takes the pointer: a point somebody wants is pressed, and dragged from there.
  const move = (event: PointerEvent) => {
    const wanted = event.clientX - event.currentTarget.getBoundingClientRect().left;
    onMove(nearest(shares, linear([0, scales.width], [0, 1])(wanted)));
  };
  const onKeyDown = (event: KeyboardEvent) => {
    const to = {
      ArrowRight: at + 1,
      ArrowUp: at + 1,
      ArrowLeft: at - 1,
      ArrowDown: at - 1,
      PageUp: at + 10,
      PageDown: at - 10,
      Home: 0,
      End: last,
    }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    onMove(Math.min(Math.max(to, 0), last));
  };
  const x = scales.x(p.share);
  return (
    <div
      className="absolute inset-0 cursor-ew-resize touch-pan-y select-none"
      onPointerDown={(e) => {
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        slider.current?.focus({ preventScroll: true });
        move(e);
      }}
      onPointerMove={(e) => e.currentTarget.hasPointerCapture(e.pointerId) && move(e)}
    >
      <div
        ref={slider}
        role="slider"
        tabIndex={0}
        aria-label="How much the model finishes"
        aria-orientation="horizontal"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(p.share * 100)}
        aria-valuetext={`${percent(p.share)} of the items, when it is at least ${sure(p.threshold)} sure. People agree with ${ofHundred(p.agreed / p.compared)} of 100, at least ${atLeast(p.low)}`}
        onKeyDown={onKeyDown}
        className="group -translate-x-1/2 absolute inset-y-0 w-11 outline-none"
        style={{ left: x }}
      >
        <span className="-translate-x-1/2 absolute inset-y-0 left-1/2 w-0.5 bg-accent" />
        <span
          className="-translate-x-1/2 -translate-y-1/2 absolute left-1/2 flex h-9 items-center rounded-full bg-accent px-1 text-on-accent shadow-pop transition-[scale] duration-200 group-hover:scale-108 group-focus-visible:outline-2 group-focus-visible:outline-accent group-focus-visible:outline-offset-2 pointer-coarse:h-11"
          style={{ top: scales.y(p.agreed / p.compared) }}
        >
          <ChevronLeft className="-mr-1 size-4" aria-hidden />
          <ChevronRight className="-ml-1 size-4" aria-hidden />
        </span>
      </div>
      <span
        className="pointer-events-none absolute bottom-2 whitespace-nowrap rounded-sm bg-raised px-2.5 py-1 font-[600] text-small shadow-pop"
        style={x > scales.width / 2 ? { right: scales.width - x + 10 } : { left: x + 10 }}
      >
        <span className="num">{sure(p.threshold)}</span> sure or more
      </span>
    </div>
  );
}
