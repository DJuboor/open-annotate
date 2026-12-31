import { type KeyboardEvent, type PointerEvent, useRef, useState } from "react";
import measured from "./first-pass.json";

const { points, questions, topics, learned_from } = measured;
const [WIDTH, HEIGHT, LOWEST] = [600, 300, 0.86];
const x = (share: number) => share * WIDTH;
const y = (agreed: number) => ((1 - Math.max(agreed, LOWEST)) / (1 - LOWEST)) * HEIGHT;
const line = (of: (p: (typeof points)[number]) => number, order = points) =>
  order.map((p) => `${x(p.share).toFixed(1)} ${y(of(p)).toFixed(1)}`).join("L");
const agreedAt = (p: (typeof points)[number]) => p.agreed / p.compared;
const percent = (n: number, digits = 0) => `${(n * 100).toFixed(digits)}%`;
const count = (n: number) => n.toLocaleString("en-US");
const inside = (n: number) => Math.min(points.length - 1, Math.max(0, n));
/** The most work that is still right 95 times in 100, for certain. */
const START = points.findLastIndex((p) => p.low >= 0.95);

export function FirstPass() {
  const [at, setAt] = useState(START);
  const chart = useRef<HTMLDivElement>(null);
  const point = points[at]!;
  const left = questions - Math.round(point.share * questions);

  const drag = (event: PointerEvent) => {
    if (event.type === "pointerdown") event.currentTarget.setPointerCapture(event.pointerId);
    else if (!event.buttons) return;
    const { left, width } = chart.current!.getBoundingClientRect();
    const share = (event.clientX - left) / width;
    const near = (p: (typeof points)[number]) => Math.abs(p.share - share);
    setAt(points.reduce((best, p, i) => (near(p) < near(points[best]!) ? i : best), 0));
  };
  const key = (event: KeyboardEvent) => {
    const by = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1, Home: -99, End: 99 }[
      event.key
    ];
    if (!by) return;
    event.preventDefault();
    setAt((n) => inside(n + by));
  };

  return (
    <section id="first-pass" className="section wide">
      <h2>Let a model do what it is sure of</h2>
      <p className="lead">
        A model answers everything, and people answer some of it without seeing what the model said.
        The curve shows how often the two agree. You choose how sure the model has to be: it
        finishes those items, and people get the rest.
      </p>
      <p className="result" aria-live="polite">
        The model finishes <b>{percent(point.share)}</b>, people get <b>{count(left)}</b> of{" "}
        {count(questions)}. They agree on <b>{percent(agreedAt(point), 1)}</b>.
      </p>
      <div className="curve">
        <div
          ref={chart}
          className="plot"
          role="slider"
          tabIndex={0}
          aria-label="How sure the model has to be"
          aria-orientation="horizontal"
          aria-valuemin={0}
          aria-valuemax={points.length - 1}
          aria-valuenow={at}
          aria-valuetext={`At least ${percent(point.threshold)} sure: ${percent(point.share)} finished, ${percent(agreedAt(point), 1)} agree`}
          onPointerDown={drag}
          onPointerMove={drag}
          onKeyDown={key}
        >
          <span className="axis all">100% agree</span>
          <span className="axis goal" style={{ top: `${(y(0.95) / HEIGHT) * 100}%` }}>
            95%
          </span>
          <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} preserveAspectRatio="none" aria-hidden="true">
            <rect width={x(point.share)} height={HEIGHT} className="done" />
            <path
              className="band"
              d={`M${line((p) => p.high)}L${line((p) => p.low, points.toReversed())}Z`}
            />
            <path className="goal" d={`M0 ${y(0.95)}H${WIDTH}`} />
            <path className="line" d={`M${line(agreedAt)}`} />
          </svg>
          <span className="cut" style={{ left: percent(point.share, 2) }}>
            <i style={{ top: `${(y(agreedAt(point)) / HEIGHT) * 100}%` }} />
          </span>
        </div>
        <div className="ends">
          <span>Model finishes nothing</span>
          <span>everything</span>
        </div>
      </div>
      <div className="notes">
        <p>
          The check never stops, because data changes and a model does not notice. Some of the items
          it is sure of keep going to people who do not see its answer, and when agreement falls,
          you see it on the curve.
        </p>
        <p>
          The model has to be at least {percent(point.threshold)} sure here. With{" "}
          {count(point.compared)} items compared, the true agreement is between{" "}
          {percent(point.low, 1)} and {percent(point.high, 1)}, which is the gray band. Drag the
          line, or use the arrow keys.
        </p>
        <p>
          This is a real measurement. A small text model (TF-IDF and logistic regression) learned
          from {count(learned_from)} questions of bank customers and sorted {count(questions)} new
          ones into {topics} topics, which people had done before. The data is{" "}
          <a href="https://github.com/PolyAI-LDN/task-specific-datasets">Banking77</a>, CC BY 4.0.
        </p>
      </div>
    </section>
  );
}
