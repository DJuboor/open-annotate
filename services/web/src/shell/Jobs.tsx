/** What runs in the background: imports, exports, suggestions. Follows people around the app. */
import { CircleAlert, CircleCheck } from "lucide-react";
import { useEffect, useRef } from "react";
import { api, type Schemas } from "@/api/client";
import { cn } from "@/lib/cn";
import { percent } from "@/lib/format";
import { Spinner } from "@/ui";
import { useOrg } from "./me";

export type Job = Schemas["JobOut"];

export const isRunning = (job: Job | null | undefined): boolean =>
  job?.state === "queued" || job?.state === "running";

/** Follows one job until it ends, and calls back once with the result. */
export function useJob(
  jobId: string | null | undefined,
  onEnd?: (job: Job) => void,
): Job | undefined {
  const { data } = api.useQuery(
    "get",
    "/jobs/{job_id}",
    { params: { path: { job_id: jobId ?? "" } } },
    {
      enabled: !!jobId,
      refetchInterval: (q) => (q.state.data && !isRunning(q.state.data) ? false : 1000),
    },
  );
  const told = useRef<string | null>(null);
  const latest = useRef(onEnd);
  latest.current = onEnd;
  useEffect(() => {
    if (!data || isRunning(data) || told.current === data.id) return;
    told.current = data.id;
    latest.current?.(data);
  }, [data]);
  return data;
}

/** What runs for an organization now. Activity asks for it again and again. */
export const activeIn = (orgId: string) => ({
  params: { path: { org_id: orgId }, query: { active: true, limit: 20 } },
});
export const NO_WORKER = "Background work is not running on this server. Tell whoever runs it.";

/** Whether nothing works in the background, as Activity has heard. */
export function useNoWorker(): boolean {
  const org = useOrg();
  const active = api.useQuery("get", "/orgs/{org_id}/jobs", activeIn(org.id), { enabled: false });
  return !!active.data?.no_worker;
}

/** What each kind of work in the background is called, also in front of "failed". */
const NAMES: Record<string, string> = {
  "answers.combine": "Using everybody's answers",
  "answers.uncombine": "Taking everybody's answers back",
  "area.label": "Giving many tasks one answer",
  "area.undo": "Taking an answer back",
  "batch.fill": "Adding tasks",
  "dataset.import": "Import of data",
  "dataset.index": "Preparing search",
  "dataset.map": "Making the map",
  "dataset.patients": "Finding the scans of each patient",
  "duplicates.edit": "Removing duplicates",
  "items.edit": "Changing many items",
  "items.process": "Reading files",
  "items.find_words": "Reading scanned pages",
  "labels.export": "Export",
  "labels.import": "Import of labels",
  "model.forget": "Removing a trained model",
  "objects.finish": "Finishing pictures",
  "pictures.cut": "Cutting pictures into pieces",
  "project.answer": "Answering what is left",
  "project.learn": "Learning from answers",
  "project.rest": "Looking through the recordings",
  "project.rest.keep": "Adding suggestions",
  "project.suggest": "Asking the model",
  "project.train": "Training a model",
  "projects.move": "Moving projects to a version",
  "project.workflow": "Changing how work goes",
  "quality.recompute": "Measuring quality",
  "samples.add": "Adding sample projects",
  "suggestions.accept": "Finishing tasks with a model",
  "tasks.edit": "Changing many tasks",
};
export const nameOfJob = (kind: string): string => NAMES[kind] ?? "Work in the background";

const ENDED: Partial<Record<Job["state"], string>> = { succeeded: "Done", cancelled: "Stopped" };

/** What a job does and how far it is, in one line. */
export function JobProgress({ job, className }: { job: Job; className?: string }) {
  const hasNoWorker = useNoWorker();
  const running = isRunning(job);
  if (job.state === "queued" && hasNoWorker) {
    return (
      <div className={cn("flex min-w-0 gap-2 text-small", className)}>
        <CircleAlert className="mt-0.75 size-3.5 shrink-0 text-bad" aria-hidden />
        <p className="min-w-0 flex-1 text-pretty">
          {nameOfJob(job.kind)}
          <span className="mt-0.5 block text-ink-3">{NO_WORKER}</span>
        </p>
      </div>
    );
  }
  // What waits has no share of the work to show, and room to say in full what it waits for.
  const isStarted = job.state === "running";
  const waits = job.state === "queued" && !job.error;
  return (
    <div className={cn("min-w-0 text-small", className)}>
      <div className="flex items-center gap-2">
        {running ? (
          <Spinner className="size-3.5 text-ink-3" />
        ) : job.state === "succeeded" ? (
          <CircleCheck className="size-3.5 text-good" aria-hidden />
        ) : (
          <CircleAlert className="size-3.5 text-bad" aria-hidden />
        )}
        <span className={cn("num min-w-0 flex-1", waits ? "flex flex-wrap gap-x-2" : "truncate")}>
          {job.error ?? (
            <>
              {nameOfJob(job.kind)}
              <span className={cn("text-ink-3", !waits && "ml-2")}>
                {ENDED[job.state] ?? job.message ?? "Waiting to start"}
              </span>
            </>
          )}
        </span>
        {isStarted && <span className="num text-ink-3">{percent(job.progress)}</span>}
      </div>
      {isStarted && (
        <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-pressed">
          <div
            className="h-full rounded-full bg-accent transition-[width] duration-500"
            style={{ width: `${Math.max(2, job.progress * 100)}%` }}
          />
        </div>
      )}
    </div>
  );
}
