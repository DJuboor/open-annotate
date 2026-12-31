/** How uploads are doing, in short and where they were started. */
import {
  Check,
  CircleAlert,
  CircleCheck,
  CirclePause,
  Pause,
  Play,
  RotateCw,
  X,
} from "lucide-react";
import { useEffect, useRef } from "react";
import { Link } from "react-router";
import { api } from "@/api/client";
import { cn } from "@/lib/cn";
import { bytes, count, duration, percent, plural } from "@/lib/format";
import { useCan } from "@/shell/me";
import { Button, ButtonLink, confirm, IconButton, ItemName, Notice, Spinner } from "@/ui";
import {
  endUpload,
  hereBefore,
  NO_WAY,
  type Progress,
  pauseUpload,
  resumeUpload,
  retryFailed,
  shareOf,
} from "./uploads";

/** What became items: files, or medical images, of which many files can be one. */
const thingsIn = (u: Progress, n: number) =>
  u.hasScans ? plural(n, "medical image") : plural(n, "file");

function Bar({ upload }: { upload: Progress }) {
  return (
    <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-pressed">
      <div
        className="h-full rounded-full bg-accent transition-[width] duration-200"
        style={{ width: percent(shareOf(upload), 1) }}
      />
    </div>
  );
}

const Sign = ({ upload }: { upload: Progress }) =>
  upload.state === "finished" ? (
    upload.failed.length ? (
      <CircleAlert className="size-3.5 shrink-0 text-bad" aria-hidden />
    ) : (
      <CircleCheck className="size-3.5 shrink-0 text-good" aria-hidden />
    )
  ) : upload.state === "paused" ? (
    <CirclePause className="size-3.5 shrink-0 text-ink-3" aria-hidden />
  ) : (
    <Spinner className="size-3.5 shrink-0 text-ink-3" />
  );

/** One upload in the list of what runs in the background. */
export function UploadLine({ upload: u }: { upload: Progress }) {
  return (
    <div className="relative text-small">
      <Link
        to={`/datasets/${u.datasetId}?add=files`}
        className={cn(
          "flex items-center gap-2 rounded-xs after:absolute after:inset-0",
          u.state === "finished" && "pr-8",
        )}
      >
        <Sign upload={u} />
        <span className="min-w-0 flex-1 truncate">
          {u.state === "finished"
            ? u.failed.length
              ? `${plural(u.failed.length, "file")} not uploaded`
              : `${thingsIn(u, u.added + u.updated)} uploaded`
            : u.state === "paused"
              ? "Upload paused"
              : u.state === "waiting"
                ? u.problem
                  ? "Upload stuck"
                  : "Waiting for connection"
                : u.isSorting
                  ? "Putting slices together"
                  : u.reading
                    ? `Reading ${u.reading}`
                    : `Uploading ${plural(u.files, "file")}`}
        </span>
        {u.state !== "finished" && <span className="num text-ink-3">{percent(shareOf(u))}</span>}
      </Link>
      {u.state === "finished" ? (
        <IconButton
          icon={X}
          label="Dismiss"
          size="xs"
          className="-top-1 -right-1.5 absolute"
          onClick={() => endUpload(u.id)}
        />
      ) : (
        <Bar upload={u} />
      )}
    </div>
  );
}

/** The same with everything that can be done about it. */
export function UploadPanel({ upload: u, onDone }: { upload: Progress; onDone: () => void }) {
  const isOver = u.state === "finished";
  const files = u.added + u.updated;
  const stop = async () => {
    const yes = await confirm({
      title: "Stop this upload?",
      body: `${plural(files, "file is", "files are")} in the dataset already and will stay. The others are not sent.`,
      action: "Stop upload",
    });
    if (yes) endUpload(u.id);
  };
  const canCreate = useCan("project.create");
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    panel.current?.scrollIntoView({ block: "center" }); // it begins below a button
  }, []);
  const isStuck = u.state === "paused" && !!u.problem;
  return (
    <section
      ref={panel}
      aria-label={`Upload to ${u.datasetName}`}
      className="rounded-md bg-pressed/60 p-5"
    >
      <div className="flex items-center gap-5">
        <Circle upload={u} />
        <div className="min-w-0 flex-1">
          <h2 className="num text-balance font-[620] text-heading">
            {isOver
              ? u.failed.length && !u.hasScans
                ? `${count(files)} of ${plural(u.files, "file")} uploaded`
                : `${thingsIn(u, files)} ${u.hasScans ? `from ${plural(u.files, "file")}` : "uploaded"}`
              : u.state === "paused"
                ? (u.problem ?? "Paused")
                : u.state === "waiting"
                  ? (u.problem ?? "The connection is gone")
                  : u.isSorting
                    ? "Putting the slices together"
                    : u.reading
                      ? /\.zip$/i.test(u.reading)
                        ? `Opening ${u.reading}`
                        : `Reading what ${u.reading} says about them`
                      : `Uploading ${plural(u.files, "file")}`}
          </h2>
          <p
            className="num mt-0.5 text-body text-ink-2 empty:hidden"
            aria-live={isOver ? "polite" : "off"}
          >
            {isOver
              ? [
                  u.added !== files && u.added && `${count(u.added)} new`,
                  u.updated && `${count(u.updated)} replaced a file of the same name`,
                ]
                  .filter(Boolean)
                  .join(", ")
              : u.state === "waiting"
                ? u.problem === NO_WAY
                  ? "Its bucket needs a CORS rule that allows PUT from this page, and an address that browsers reach. Or whoever runs this server turns on OA_STORAGE_PROXY. The upload goes on by itself then."
                  : `This goes on by itself when ${u.problem ? "that is solved" : "it is back"}.`
                : [
                    `${bytes(u.sentBytes)} of ${bytes(u.bytes)}`,
                    files > 0 &&
                      !u.hasScans &&
                      `${count(files)} of ${count(u.files)} in the dataset`,
                    u.left !== null && u.state === "running" && `about ${duration(u.left)} left`,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
          </p>
          {isOver && u.firstId && <HereBefore upload={u} since={u.firstId} />}
        </div>
      </div>
      {!isOver && (
        <p className="mt-3 text-ink-3 text-small">
          You can use the rest of the app meanwhile. Closing this tab stops it.
        </p>
      )}
      {isOver && u.problem && (
        <Notice tone="bad" className="mt-4">
          {u.problem}
        </Notice>
      )}
      {isOver && u.notes.length > 0 && (
        <ul className="num mt-4 max-h-56 space-y-1.5 overflow-auto text-body text-ink-2">
          {u.notes.map((note) => (
            <li key={note}>{note}</li>
          ))}
        </ul>
      )}
      {u.failed.length > 0 && (
        <details open className="mt-4 text-body">
          <summary className="cursor-pointer font-[560] text-bad">
            {plural(u.failed.length, "file")} could not be uploaded
          </summary>
          <ul className="mt-2 max-h-48 divide-y divide-line overflow-auto text-small">
            {u.failed.slice(0, 200).map((f) => (
              <li key={f.path} className="flex gap-3 py-1.5 max-sm:flex-col max-sm:gap-0">
                <ItemName name={f.path} className="flex-1" />
                <span className="text-ink-3">{f.error}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
      <div className="mt-5 flex flex-wrap gap-2">
        {isOver ? (
          <>
            {files > 0 && (
              <Button
                variant="primary"
                onClick={() => {
                  endUpload(u.id);
                  onDone();
                }}
              >
                Show items
              </Button>
            )}
            {files > 0 && canCreate && (
              <ButtonLink to={`/projects/new?dataset=${u.datasetId}`}>
                New project with them
              </ButtonLink>
            )}
            {u.failed.length > 0 && (
              <Button icon={RotateCw} onClick={() => retryFailed(u.id)}>
                Try {plural(u.failed.length, "file")} again
              </Button>
            )}
            {!files && (
              <Button variant="ghost" onClick={() => endUpload(u.id)}>
                Dismiss
              </Button>
            )}
          </>
        ) : (
          <>
            {u.state === "paused" ? (
              <Button
                variant={isStuck ? "primary" : "secondary"}
                icon={Play}
                onClick={() => resumeUpload(u.id)}
              >
                Go on
              </Button>
            ) : (
              <Button icon={Pause} onClick={() => pauseUpload(u.id)}>
                Pause
              </Button>
            )}
            <Button variant="ghost" onClick={stop}>
              Stop this upload
            </Button>
          </>
        )}
      </div>
    </section>
  );
}

/** How many of the new files the dataset had already, once they are read. */
function HereBefore({ upload: u, since }: { upload: Progress; since: string }) {
  const { data } = api.useQuery(
    "get",
    "/datasets/{dataset_id}/duplicates/count",
    { params: { path: { dataset_id: u.datasetId }, query: { since } } },
    { refetchInterval: (q) => (q.state.data && !q.state.data.processing ? false : 2000) },
  );
  const said = data && hereBefore(data, u.added);
  return (
    <p className="num mt-0.5 text-body empty:hidden" aria-live="polite">
      {said && (
        <>
          {said}{" "}
          <Link
            to={`/datasets/${u.datasetId}/duplicates?since=${since}`}
            className="text-accent-ink underline-offset-3 hover:underline"
          >
            Look at them
          </Link>
        </>
      )}
    </p>
  );
}

const RADIUS = 27;
const AROUND = 2 * Math.PI * RADIUS;

/** How far it is, as a ring that closes. */
function Circle({ upload: u }: { upload: Progress }) {
  const isOver = u.state === "finished";
  const share = isOver ? 1 : shareOf(u);
  const failed = isOver && u.failed.length > 0;
  return (
    <span className="relative grid size-16 shrink-0 place-items-center">
      <svg viewBox="0 0 64 64" className="-rotate-90 absolute inset-0" aria-hidden="true">
        <circle cx="32" cy="32" r={RADIUS} fill="none" strokeWidth="6" className="stroke-line-2" />
        <circle
          cx="32"
          cy="32"
          r={RADIUS}
          fill="none"
          strokeWidth="6"
          strokeLinecap="round"
          strokeDasharray={AROUND}
          strokeDashoffset={AROUND * (1 - share)}
          className={cn(
            "transition-[stroke-dashoffset] duration-200",
            failed ? "stroke-bad" : isOver ? "stroke-good" : "stroke-accent",
            u.state !== "running" && !isOver && "opacity-50",
          )}
        />
      </svg>
      {failed ? (
        <CircleAlert className="size-6 text-bad" aria-hidden />
      ) : isOver ? (
        <Check className="size-7 animate-pop text-good" strokeWidth={2.5} aria-hidden />
      ) : (
        <span className="num font-[640] text-body">{percent(share)}</span>
      )}
    </span>
  );
}
