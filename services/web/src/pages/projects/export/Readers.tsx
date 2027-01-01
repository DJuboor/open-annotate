/** How far readers agree about sizes, for studies whose result is a size. */
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { http, type Schemas } from "@/api/client";
import { plural } from "@/lib/format";
import { useProject } from "@/shell/project";
import { Select } from "@/ui";
import { Chart, Plot, ticksBetween } from "@/ui/chart";
import type { Options } from "./formats";

type Measure = Schemas["ReadersAgree"];

const NAMES: Record<string, string> = {
  length_mm: "longest diameter",
  width_mm: "diameter across it",
  area_mm2: "area on its largest slice",
  volume_ml: "volume",
};

const short = (value: number) =>
  value.toLocaleString("en-US", { maximumSignificantDigits: Math.abs(value) < 100 ? 3 : 4 });

export function Readers({ options }: { options: Options }) {
  const project = useProject();
  const { data } = useQuery({
    queryKey: ["export-readers", project.id, options],
    queryFn: async ({ signal }) => {
      const { data } = await http.POST("/projects/{project_id}/exports/readers", {
        params: { path: { project_id: project.id } },
        body: { format: "measurements", options: { ...options, all_labels: true } },
        signal,
      });
      return data!;
    },
    staleTime: 0,
    placeholderData: (before) => before,
  });
  if (!data) return null;
  const measures = data.measures.filter((m) => m.pairs.length);
  if (!measures.length)
    return (
      <p className="text-pretty text-ink-2 text-small">
        Once two people have measured the same scans, this also says how far they agree.
        {(project.workflow.labels_per_item ?? 1) < 2 &&
          " In the settings of the project you can have several people label each item."}
      </p>
    );
  const nameOf = (id: string) => project.label_schema.classes?.find((c) => c.id === id)?.name ?? id;
  return (
    <section className="space-y-8">
      <div>
        <h2 className="font-[640] text-title">How far do readers agree?</h2>
        <p className="mt-1 text-pretty text-ink-2 text-small">
          Each point is something that two people measured. Up and down is how far they are apart,
          to the right it is larger. 95 of 100 differences are expected in the band.
        </p>
      </div>
      {measures.map((m) => (
        <Agreement key={`${m.class_id} ${m.measure}`} of={m} owner={nameOf(m.class_id)} />
      ))}
    </section>
  );
}

function Agreement({ of, owner }: { of: Measure; owner: string }) {
  const [chosen, setChosen] = useState(0);
  const pair = of.pairs[chosen] ?? of.pairs[0]!;
  const points = pair.points.toSorted((a, b) => a[0] - b[0]);
  const unit = of.unit.replace("2", "²");
  const sizes = points.map(([size]) => size);
  const from = Math.min(...sizes);
  const to = Math.max(...sizes);
  const room = (to - from) * 0.08 || Math.abs(to) * 0.1 || 1;
  const x: [number, number] = [from - room, to + room];
  const off = [0, pair.low, pair.high, ...points.map(([, apart]) => apart)];
  const most = (Math.max(...off.map(Math.abs)) || 1) * 1.1;
  const y: [number, number] = [-most, most];
  const known =
    of.correlation === null
      ? "All are of one size, so there is no correlation."
      : `Intraclass correlation ${of.correlation.toFixed(2)}${
          of.low !== null && of.high !== null
            ? `, probably between ${of.low.toFixed(2)} and ${of.high.toFixed(2)}`
            : ""
        }.`;
  const title = `${owner}, ${NAMES[of.measure] ?? of.measure}`;
  return (
    <Chart
      title={title}
      note={
        <>
          <span title={of.same_readers ? "ICC(2,1)" : "ICC(1,1)"}>{known}</span>{" "}
          {plural(of.things, "measurement")} by {plural(of.readers, "reader")}.
        </>
      }
      table={{
        head: [`Mean of both, ${unit}`, `Apart, ${unit}`],
        body: points.map(([size, apart]) => [short(size), short(apart)]),
      }}
    >
      {of.pairs.length > 1 && (
        <Select
          aria-label="Which two readers"
          size="sm"
          className="mb-3 w-full max-w-72"
          value={String(chosen)}
          onChange={(value) => setChosen(Number(value))}
          options={of.pairs.map((p, i) => ({
            value: String(i),
            label: `${p.first} and ${p.second}`,
          }))}
        />
      )}
      <Plot
        label={`${title}: differences between ${pair.first} and ${pair.second}`}
        height={190}
        x={{
          domain: x,
          ticks: ticksBetween(x, 5).map((at) => ({ at, name: `${short(at)} ${unit}` })),
        }}
        y={{ domain: y, ticks: ticksBetween(y, 4), format: short }}
        positions={sizes}
        readout={(i) => ({
          title: `${short(points[i]![0])} ${unit}`,
          rows: [{ name: "apart", value: `${short(points[i]![1])} ${unit}` }],
        })}
      >
        {({ x, y, width, active }) => (
          <>
            <rect
              width={width}
              y={y(pair.high)}
              height={Math.max(1, y(pair.low) - y(pair.high))}
              className="fill-accent/12"
            />
            <line x2={width} y1={y(0)} y2={y(0)} className="stroke-ink-4" />
            <line
              x2={width}
              y1={y(pair.bias)}
              y2={y(pair.bias)}
              strokeWidth={2}
              className="stroke-accent"
            />
            {points.map(([size, apart], i) => (
              <circle
                key={i}
                cx={x(size)}
                cy={y(apart)}
                r={active === i ? 5.5 : 4}
                strokeWidth={1.5}
                className="fill-accent stroke-canvas"
              />
            ))}
          </>
        )}
      </Plot>
      <p className="mt-2 text-pretty text-ink-2 text-small">
        {pair.first} measured {short(Math.abs(pair.bias))} {unit} {pair.bias < 0 ? "less" : "more"}{" "}
        than {pair.second} on average. Differences from {short(pair.low)} to {short(pair.high)}{" "}
        {unit} are usual.
      </p>
    </Chart>
  );
}
