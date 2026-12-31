/** How the score grew with the labels: every point is a model, all checked on the same pictures. */
import { count, percent } from "@/lib/format";
import { DOCKED, useMedia } from "@/lib/media";
import { Chart, Crosshair, Plot, path, ticksBetween } from "@/ui";
import { niceTicks } from "@/ui/chart/scale";
import { outlook, type Trained } from "./words";

export function Growth({ models }: { models: Trained[] }) {
  const isSmall = useMedia(DOCKED);
  const places = models.flatMap((m) => (m.score ? [{ ...m, score: m.score }] : []));
  const last = places.at(-1);
  if (!last || places.length < 2) return null;
  const most = Math.max(...places.map((p) => p.pictures));
  const ticks = niceTicks(most, isSmall ? 4 : 5, true).filter((t) => t <= most);
  return (
    <Chart
      title="Is more labeling worth it?"
      note={outlook(places)}
      table={{
        head: ["Model", "Learned from", "Finds", "Is right", "mAP50"],
        body: places.map((p) => [
          p.name,
          count(p.pictures),
          percent(p.score.found),
          percent(p.score.right),
          percent(p.score.ap50),
        ]),
      }}
    >
      <Plot
        label={`From ${percent(places[0]!.score.ap50)} with ${count(places[0]!.pictures)} pictures to ${percent(last.score.ap50)} with ${count(last.pictures)}`}
        height={isSmall ? 200 : 260}
        x={{ domain: [0, most], ticks: ticks.map((at) => ({ at, name: count(at) })) }}
        y={{ domain: [0, 1], ticks: ticksBetween([0, 1], 5), format: (v) => percent(v) }}
        positions={places.map((p) => p.pictures)}
        readout={(i) => ({
          title: `${places[i]!.name}, ${count(places[i]!.pictures)} pictures`,
          rows: [
            { name: "of the objects found", value: percent(places[i]!.score.found) },
            { name: "of what it finds is right", value: percent(places[i]!.score.right) },
            { name: "mAP50", value: percent(places[i]!.score.ap50) },
          ],
        })}
      >
        {({ x, y, height, active }) => (
          <>
            {active !== null && <Crosshair x={x(places[active]!.pictures)} height={height} />}
            <path
              d={path(places.map((p) => [x(p.pictures), y(p.score.ap50)]))}
              fill="none"
              strokeWidth={3}
              strokeLinejoin="round"
              strokeLinecap="round"
              className="stroke-accent"
            />
            {places.map((p) => (
              <circle
                key={p.id}
                cx={x(p.pictures)}
                cy={y(p.score.ap50)}
                r={5}
                className="fill-accent"
              />
            ))}
          </>
        )}
      </Plot>
      <p className="mt-1.5 text-center text-caption text-ink-3">
        Pictures it learned from. The height is mAP50, on the same {count(last.score.pictures)}{" "}
        pictures for all
      </p>
    </Chart>
  );
}
