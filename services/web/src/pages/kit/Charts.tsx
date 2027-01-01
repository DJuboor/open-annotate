import { useState } from "react";
import { percent } from "@/lib/format";
import { daysOf, type Period } from "@/lib/period";
import {
  ClassName,
  DailyColumns,
  DailyLines,
  DownloadLink,
  Histogram,
  Interval,
  Matrix,
  PeriodPicker,
  RankedBars,
  Spark,
  Strip,
} from "@/ui";

const DAYS = Array.from({ length: 28 }, (_, i) =>
  new Date(Date.UTC(2026, 10, 24 + i)).toISOString().slice(0, 10),
);
const wave = (i: number, size: number) => Math.round(size * (1.2 + Math.sin(i * 1.7) * 0.6));
const DONE = DAYS.map((_, i) => (i % 7 > 4 ? 0 : wave(i, 40)));
const REVIEW = DAYS.map((_, i) => (i % 7 > 4 ? 0 : wave(i + 3, 12)));
const AGREED = DAYS.map((_, i) => (i % 7 > 4 ? null : 0.78 + Math.sin(i / 5) * 0.08 + i / 400));
const NAMES = ["Car", "Person", "Bicycle", "Traffic light"].map((name, i) => ({
  id: String(i),
  name,
  color: ["#2563EB", "#E11D48", "#059669", "#D97706"][i]!,
}));
const COUNTS = [
  [412, 3, 0, 0],
  [8, 231, 14, 0],
  [1, 22, 61, 2],
  [0, 0, 0, 48],
];
const BINS = Array.from({ length: 24 }, (_, i) => ({
  from: i / 24,
  to: (i + 1) / 24,
  count: Math.round(900 * Math.exp(-(((i - 14) / 5) ** 2))),
}));

export function Charts() {
  const [range, setRange] = useState<[number, number] | null>([0.25, 0.5]);
  const [period, setPeriod] = useState<Period>({ ...daysOf("month"), preset: "month" });
  return (
    <div className="grid gap-x-10 gap-y-9 lg:grid-cols-2">
      <DailyColumns
        title="Finished each day"
        note="Tasks that became final, and those that wait for a reviewer"
        days={DAYS}
        series={[
          { name: "Done", values: DONE },
          { name: "In review", values: REVIEW, look: "pale" },
        ]}
      />
      <DailyLines
        title="Agreement"
        note="How often two people gave the same labels"
        days={DAYS}
        series={[
          { name: "This project", values: AGREED },
          { name: "All projects", values: AGREED.map((v) => v && v - 0.06) },
        ]}
        max={1}
        format={(v) => percent(v)}
      />
      <div>
        <h3 className="mb-3 font-medium text-body">Labels of each class</h3>
        <RankedBars
          label="Labels of each class"
          rows={NAMES.map((n, i) => ({
            id: n.id,
            name: <ClassName name={n.name} color={n.color} />,
            color: n.color,
            value: [8412, 2310, 640, 48][i]!,
            to: "/kit",
          }))}
        />
        <div className="mt-6 flex items-center gap-4 text-small">
          The last four weeks <Spark values={DONE} label="Finished tasks, last four weeks" />
          <PeriodPicker value={period} onChange={setPeriod} />
          <DownloadLink path="/openapi.json" query={{}}>
            Download
          </DownloadLink>
        </div>
        <Histogram
          className="mt-6 w-60"
          label="Brightness"
          bins={BINS}
          format={(v) => v.toFixed(2)}
          range={range}
          onRange={setRange}
        />
      </div>
      <div>
        <h3 className="mb-3 font-medium text-body">How much people agree about each class</h3>
        <Strip
          label="How much people agree about each class"
          points={NAMES.map((n, i) => ({
            ...n,
            value: [0.98, 0.94, 0.93, 0.71][i]!,
            isFaint: i === 3,
            note: "",
          }))}
          domain={[0.6, 1]}
          ticks={[0.6, 0.7, 0.8, 0.9, 1]}
          format={(v) => percent(v)}
          onSelect={() => {}}
        />
        <div className="mt-6 flex items-center gap-4 text-small">
          Where a number surely lies
          <Interval value={0.66} low={0.37} high={0.81} domain={[-0.5, 1]} />
        </div>
      </div>
      <Matrix
        label="What the model said against what people said"
        rowTitle="People"
        columnTitle="Model"
        rows={NAMES}
        columns={NAMES}
        cell={(i, j) => {
          const row = COUNTS[i]!;
          return { share: row[j]! / row.reduce((a, b) => a + b, 0), text: String(row[j]) };
        }}
        describe={(i, j) =>
          `${COUNTS[i]![j]} times people said ${NAMES[i]!.name} and the model ${NAMES[j]!.name}`
        }
        onOpen={() => {}}
      />
    </div>
  );
}
