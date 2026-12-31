/** Uploads and work in the background, as one ring that fills. It is there only while something runs. */
import { useQueryClient } from "@tanstack/react-query";
import { Check, CircleAlert, X } from "lucide-react";
import { useEffect, useRef } from "react";
import { api } from "@/api/client";
import { cn } from "@/lib/cn";
import { percent, plural } from "@/lib/format";
import { UploadLine } from "@/pages/datasets/UploadTray";
import { shareOf, useUploads } from "@/pages/datasets/uploads";
import { tasksChanged } from "@/pages/projects/tasks/data";
import { Ago, IconButton, messageOf, Popover, toast } from "@/ui";
import { activeIn, JobProgress, NO_WORKER } from "./Jobs";
import { useOrg } from "./me";

function useRunning() {
  const org = useOrg();
  const { data } = api.useQuery("get", "/orgs/{org_id}/jobs", activeIn(org.id), {
    refetchInterval: (q) => (q.state.data?.items.length ? 1500 : 15_000),
    retry: false,
  });
  return data;
}

/** Has the open page read its numbers again when work on a project is over. */
export function ReadAgain(): null {
  const jobs = useRunning()?.items;
  const before = useRef<string[]>([]);
  useEffect(() => {
    if (!jobs) return;
    const running = jobs.filter((j) => j.project_id).map((j) => j.id);
    if (before.current.some((id) => !running.includes(id))) void tasksChanged();
    before.current = running;
  }, [jobs]);
  return null;
}

export function Activity({ side, round }: { side: "right" | "top"; round?: boolean }) {
  const client = useQueryClient();
  const uploads = useUploads((s) => s.uploads);
  const { items: jobs = [], no_worker: noWorker = false } = useRunning() ?? {};
  const cancel = api.useMutation("post", "/jobs/{job_id}/cancel", {
    onSuccess: () => client.invalidateQueries({ queryKey: ["get", "/orgs/{org_id}/jobs"] }),
    onError: (error) => toast(messageOf(error), undefined, "bad"),
  });
  const running = [
    ...uploads.filter((u) => u.state !== "finished").map(shareOf),
    ...jobs.map((j) => j.progress),
  ];
  const isOver = noWorker || !running.length;
  // What is finished says nothing about how far the rest is.
  if (!running.length) running.push(...uploads.map(() => 1));
  if (!running.length && !noWorker) return null;
  const share = running.reduce((sum, x) => sum + x, 0) / Math.max(running.length, 1);
  const failed = noWorker || uploads.some((u) => u.failed.length);
  return (
    <Popover
      side={side}
      align="end"
      className="w-88 p-0"
      trigger={
        <button
          type="button"
          aria-label={
            noWorker
              ? "Background work is not running"
              : `${plural(running.length, "thing")} in the background, ${percent(share)}`
          }
          className={cn(
            "num pointer-events-auto grid shrink-0 place-items-center rounded-full font-[640] text-micro transition-colors",
            round ? "size-15 bg-raised shadow-pop" : "size-13 hover:bg-hover",
          )}
        >
          <Ring share={share} failed={failed} isOver={isOver} />
        </button>
      }
    >
      <ul className="divide-y divide-line">
        {noWorker && !jobs.length && <li className="px-4 py-3 text-small">{NO_WORKER}</li>}
        {uploads.map((u) => (
          <li key={u.id} className="px-4 py-3">
            <UploadLine upload={u} />
          </li>
        ))}
        {jobs.map((job) => (
          <li key={job.id} className="flex items-start gap-2 py-3 pr-2.5 pl-4">
            <div className="min-w-0 flex-1">
              <JobProgress job={job} />
              <p className="mt-1 text-caption text-ink-3">
                Started <Ago value={job.created_at} />
              </p>
            </div>
            <IconButton
              icon={X}
              label="Stop"
              size="xs"
              onClick={() => cancel.mutate({ params: { path: { job_id: job.id } } })}
            />
          </li>
        ))}
      </ul>
    </Popover>
  );
}

function Ring({ share, failed, isOver }: { share: number; failed: boolean; isOver: boolean }) {
  const around = 2 * Math.PI * 17;
  const Sign = failed ? CircleAlert : Check;
  return (
    <span className="relative grid size-10 place-items-center">
      <svg viewBox="0 0 40 40" aria-hidden="true" className="-rotate-90 absolute inset-0">
        <circle cx="20" cy="20" r="17" fill="none" strokeWidth="3.5" className="stroke-pressed" />
        <circle
          cx="20"
          cy="20"
          r="17"
          fill="none"
          strokeWidth="3.5"
          strokeLinecap="round"
          strokeDasharray={around}
          strokeDashoffset={around * (1 - Math.max(share, 0.03))}
          className={cn(
            "transition-[stroke-dashoffset] duration-700",
            failed ? "stroke-bad" : "stroke-accent",
          )}
        />
      </svg>
      {isOver ? (
        <Sign className={cn("size-4.5", failed ? "text-bad" : "text-accent-ink")} aria-hidden />
      ) : (
        percent(share)
      )}
    </span>
  );
}
