/** How far the map of a dataset is, and what is missing on it. Nothing while everything is there. */
import type { ReactNode } from "react";
import { api, refresh } from "@/api/client";
import { cn } from "@/lib/cn";
import { count, plural } from "@/lib/format";
import { DOCKED, useMedia } from "@/lib/media";
import { InBar, ISLAND, useFloatingBar } from "@/shell/bar";
import { isRunning, JobProgress } from "@/shell/Jobs";
import { useCan } from "@/shell/me";
import { Button, type Modality, toastError } from "@/ui";
import type { DatasetMapStatus } from "../explore/data";
import type { Alike } from "../explore/state";
import { Ways } from "../explore/WaySwitch";
import { nameOfWay } from "../explore/ways";

export function MapNote({ status }: { status: DatasetMapStatus }) {
  const canWrite = useCan("data.write");
  const make = api.useMutation("post", "/datasets/{dataset_id}/map", {
    onSuccess: () => void refresh("/datasets/{dataset_id}/map"),
    onError: toastError,
  });
  const { job, reason, map, possible, placed, way, ways, dataset_id, minutes } = status;
  // With several maps it has to be clear which one is meant.
  const which = way && ways.length > 1 ? `map by ${nameOfWay(way).toLowerCase()}` : "map";
  if (job && isRunning(job)) {
    return (
      <div className="mb-3 max-w-xl rounded-md bg-hover px-4 py-3">
        <JobProgress job={job} />
      </div>
    );
  }
  if (reason) return <p className="mb-3 text-ink-3 text-small">{reason}.</p>;
  const missing = possible - placed;
  if (!missing || (!canWrite && map)) return null;
  const long = minutes > 1 ? `about ${plural(minutes, "minute")}` : "about a minute";
  return (
    <div className="mb-3 flex max-w-xl flex-wrap items-center gap-x-4 gap-y-2 rounded-md bg-hover py-2.5 pr-2.5 pl-4 text-small">
      <p className="min-w-0 flex-1 basis-48 text-pretty">
        {job?.error
          ? `The ${which} could not be made: ${job.error}`
          : map
            ? `${count(missing)} more could be on the ${which}. That takes ${long}.`
            : which === "map"
              ? `A map puts similar items next to each other and finds what you describe. That takes ${long}.`
              : `There is no ${which} yet. Making it takes ${long}.`}
      </p>
      {canWrite && (
        <Button
          size="sm"
          loading={make.isPending}
          onClick={() => make.mutate({ params: { path: { dataset_id }, query: { way } } })}
        >
          {job?.error ? "Try again" : map ? "Add them" : "Make the map"}
        </Button>
      )}
    </div>
  );
}

/** In the place of a map that is not there, while those of other ways are. */
export function NoMap({
  status,
  alike,
  kind,
  switcher,
}: {
  status: DatasetMapStatus;
  alike: Alike;
  kind: Modality | undefined;
  switcher: ReactNode;
}) {
  useFloatingBar();
  const isDocked = useMedia(DOCKED);
  return (
    <div className="relative grid h-full place-items-center bg-[var(--map)] p-4 max-md:fixed max-md:inset-0">
      {!isDocked && (
        <InBar>
          <div className={cn(ISLAND, "pointer-events-auto p-1")}>{switcher}</div>
        </InBar>
      )}
      {/* Where it is on a map, so that it stays under the pointer. */}
      <div
        className={cn(
          ISLAND,
          "absolute md:top-29 md:right-3 md:w-58 md:p-1.5 lg:top-18",
          "max-md:bottom-28 max-md:left-1/2 max-md:-translate-x-1/2 max-md:p-1",
        )}
      >
        <Ways
          alike={alike}
          kind={kind}
          className={cn("flex", alike.ways.length > 3 && "md:[&>button]:px-1")}
        />
      </div>
      <div className={cn(ISLAND, "flex w-full max-w-md flex-col items-start gap-3 p-3")}>
        {isDocked && switcher}
        <div className="w-full [&>*]:mb-0 [&>div]:bg-transparent">
          <MapNote status={status} />
        </div>
      </div>
    </div>
  );
}
