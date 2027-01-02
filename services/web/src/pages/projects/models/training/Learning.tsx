/** While a model is trained: how good it is so far, and how long it still takes. */
import { api } from "@/api/client";
import { count, percent, plural } from "@/lib/format";
import { DOCKED, useMedia } from "@/lib/media";
import { useProject } from "@/shell/project";
import { Button, Chart, Cover, Crosshair, Info, Plot, path, ticksBetween, toastError } from "@/ui";
import { Stand } from "../Stand";
import { readAgain } from "./data";
import { about, inWords, type Now } from "./words";

const DOING: Record<string, string> = {
  waiting: "Waiting for another training",
  fetching: "Fetching pictures",
  packing: "Packing the model",
  done: "Checking it",
};

export function Learning({ now }: { now: Now }) {
  const project = useProject();
  const stop = api.useMutation("post", "/projects/{project_id}/training/stop", {
    onSuccess: () => readAgain(),
    onError: toastError,
  });
  const cancel = api.useMutation("post", "/jobs/{job_id}/cancel", {
    onSuccess: () => readAgain(),
    onError: toastError,
  });
  const said = now.training;
  const rounds = said?.rounds ?? [];
  const left = said?.state === "training" ? said.seconds_left : null;
  // There is something worth keeping once it was checked for the first time.
  const canKeep = said?.state === "training" && !!said.score;
  const isOver = said?.state === "packing" || said?.state === "done";
  return (
    <Stand
      before="Training a model"
      number={percent(now.job.progress)}
      after={
        typeof left === "number"
          ? `done, ${about(left)} at most to go`
          : (said && DOING[said.state]) || "Reading labels"
      }
      aside={
        rounds.length > 0 ? (
          <Rounds rounds={rounds} />
        ) : (
          <Cover
            looks={project.covers}
            modality={project.modality}
            room={5}
            className="h-52 rounded-lg lg:h-80"
          />
        )
      }
    >
      {said?.score && <p className="text-pretty text-body">So far {inWords(said.score)}</p>}
      <p className="text-pretty text-body text-ink-2">
        From {plural(now.pictures, "picture")}{" "}
        <Info>It goes on when you leave this page, and ends when it no longer gets better.</Info>
      </p>
      {!isOver && (
        <Button
          loading={stop.isPending || stop.isSuccess || cancel.isPending} // until it has ended
          onClick={() =>
            canKeep
              ? stop.mutate({ params: { path: { project_id: project.id } } })
              : cancel.mutate({ params: { path: { job_id: now.job.id } } })
          }
        >
          {canKeep ? "Stop and keep" : "Stop"}
        </Button>
      )}
    </Stand>
  );
}

function Rounds({ rounds }: { rounds: { pictures: number; ap50: number }[] }) {
  const isSmall = useMedia(DOCKED);
  const places = [{ pictures: 0, ap50: 0 }, ...rounds];
  const last = places.at(-1)!;
  return (
    <Chart
      title="So far"
      about="mAP50 on pictures it does not learn from, after each look at the others."
      table={{
        head: ["Pictures looked at", "mAP50"],
        body: rounds.map((r) => [count(r.pictures), percent(r.ap50)]),
      }}
    >
      <Plot
        label={`${percent(last.ap50)} after ${count(last.pictures)} pictures`}
        height={isSmall ? 200 : 300}
        x={{
          domain: [0, last.pictures],
          ticks: [0, last.pictures].map((at) => ({ at, name: count(at) })),
        }}
        y={{ domain: [0, 1], ticks: ticksBetween([0, 1], 5), format: (v) => percent(v) }}
        positions={places.map((p) => p.pictures)}
        readout={(i) => ({
          title: `After ${count(places[i]!.pictures)} pictures`,
          rows: [{ name: "mAP50", value: percent(places[i]!.ap50) }],
        })}
      >
        {({ x, y, height, active }) => (
          <>
            {active !== null && <Crosshair x={x(places[active]!.pictures)} height={height} />}
            <path
              d={path(places.map((p) => [x(p.pictures), y(p.ap50)]))}
              fill="none"
              strokeWidth={3}
              strokeLinejoin="round"
              strokeLinecap="round"
              className="stroke-accent"
            />
            <circle cx={x(last.pictures)} cy={y(last.ap50)} r={5} className="fill-accent" />
          </>
        )}
      </Plot>
      <p className="mt-1.5 text-center text-caption text-ink-3">Pictures looked at</p>
    </Chart>
  );
}
