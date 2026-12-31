/** How far the map of a dataset is, and what is missing on it. Nothing while everything is there. */
import { api, refresh } from "@/api/client";
import { count } from "@/lib/format";
import { isRunning, JobProgress } from "@/shell/Jobs";
import { useCan } from "@/shell/me";
import { Button, toastError } from "@/ui";
import type { DatasetMapStatus } from "../explore/data";

export function MapNote({ status }: { status: DatasetMapStatus }) {
  const canWrite = useCan("data.write");
  const make = api.useMutation("post", "/datasets/{dataset_id}/map", {
    onSuccess: () => void refresh("/datasets/{dataset_id}/map"),
    onError: toastError,
  });
  const { job, reason, map, possible, placed } = status;
  if (job && isRunning(job)) {
    return (
      <div className="mb-3 max-w-xl rounded-md bg-hover px-4 py-3">
        <JobProgress job={job} />
      </div>
    );
  }
  if (reason) return <p className="mb-3 text-ink-3 text-small">{reason}</p>;
  const missing = possible - placed;
  if (!missing || !canWrite) return null;
  return (
    <div className="mb-3 flex max-w-xl flex-wrap items-center gap-x-4 gap-y-2 rounded-md bg-hover py-2.5 pr-2.5 pl-4 text-small">
      <p className="min-w-0 flex-1 basis-48 text-pretty">
        {job?.error
          ? `The map could not be made: ${job.error}`
          : map
            ? `${count(missing)} more could be on the map.`
            : "A map puts similar items next to each other and finds what you describe."}
      </p>
      <Button
        size="sm"
        loading={make.isPending}
        onClick={() => make.mutate({ params: { path: { dataset_id: status.dataset_id } } })}
      >
        {job?.error ? "Try again" : map ? "Add them" : "Make a map"}
      </Button>
    </div>
  );
}
