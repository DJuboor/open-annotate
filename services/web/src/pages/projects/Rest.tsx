/**
 * What looks like a label in the other recordings of the project: the most alike first, a slider
 * for how alike it must be, and what lies on both sides of that border, because that is where
 * people decide. Kept places become suggestions. See finding/rest.py.
 */

import { keepPreviousData, useQueries } from "@tanstack/react-query";
import { ChevronLeft, LineChart, RotateCcw, X } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router";
import { api, refresh, type Schemas } from "@/api/client";
import { cn } from "@/lib/cn";
import { clock, count, plural } from "@/lib/format";
import { useShortcuts } from "@/lib/shortcuts";
import { isRunning, JobProgress, useJob } from "@/shell/Jobs";
import { type Project, useCanInProject, useProject } from "@/shell/project";
import {
  Button,
  ButtonLink,
  Empty,
  LoadError,
  Notice,
  Page,
  Skeleton,
  Swatch,
  Tooltip,
  toast,
  toastError,
  Waiting,
} from "@/ui";
import { tasksAt } from "./parts";
import { Shape } from "./rest/Shape";
import { countAt, shareOf } from "./rest/share";

type Rest = Schemas["RestOut"];
type Place = Schemas["RestPlace"];
type SchemaClass = { name: string; color: string };

const PAGE = 48; // places that are asked for at once
const ROW = 12; // places on each side of the border
const BEST = 4; // of the most alike

export default function RestPage() {
  const project = useProject();
  const allowed = useCanInProject("project.manage");
  const params = { params: { path: { project_id: project.id } } };
  const { data, error, refetch } = api.useQuery("get", "/projects/{project_id}/rest", params, {
    enabled: allowed,
  });
  const followed = useJob(data?.job?.id, () =>
    refresh("/projects/{project_id}/rest", "/projects/{project_id}/rest/places"),
  );
  if (!allowed)
    return (
      <Frame>
        <Empty title="You cannot search all recordings here">
          Somebody who manages this project can. In one recording, “Find the rest” does it for you.
        </Empty>
      </Frame>
    );
  if (error && !data)
    return (
      <Frame>
        <LoadError error={error} retry={refetch} />
      </Frame>
    );
  if (data === undefined)
    return (
      <Frame>
        <Waiting>
          <Skeleton className="h-80 rounded-lg" />
        </Waiting>
      </Frame>
    );
  if (!data)
    return (
      <Frame>
        <Empty
          icon={LineChart}
          title="Nothing was searched yet"
          action={<ButtonLink to={tasksAt(project.id)}>Choose a recording</ButtonLink>}
        >
          Open a recording, mark one example, select it, and press “In all recordings”. What looks
          like it in the others is shown here.
        </Empty>
      </Frame>
    );
  return (
    <Searched
      key={data.job?.id ?? data.item_id}
      project={project}
      rest={data}
      job={followed ?? data.job ?? undefined}
    />
  );
}

const Frame = ({ children }: { children: React.ReactNode }) => (
  <Page title="In all recordings">{children}</Page>
);

function Searched({
  project,
  rest,
  job,
}: {
  project: Project;
  rest: Rest;
  job: Schemas["JobOut"] | undefined;
}) {
  const cancel = api.useMutation("post", "/jobs/{job_id}/cancel", { onError: toastError });
  const found = project.label_schema.classes?.find((c) => c.id === rest.class_id);
  const own = { name: found?.name ?? rest.class_id, color: found?.color ?? "#888888" };
  const hasResult = rest.picture.length > 0 && !isRunning(job);
  return (
    <Page title={`${own.name} in all recordings`} width="fluid">
      <ButtonLink
        to={rest.task_id ? `/tasks/${rest.task_id}?at=${rest.start_ms}` : tasksAt(project.id)}
        size="sm"
        variant="ghost"
        icon={ChevronLeft}
        className="-ml-3 mb-3"
      >
        Back to the recording
      </ButtonLink>
      {job && isRunning(job) ? (
        <div className="max-w-2xl rounded-md bg-surface p-5 shadow-card">
          <div className="flex items-center gap-4">
            <JobProgress job={job} className="flex-1" />
            <Button
              size="sm"
              icon={X}
              loading={cancel.isPending}
              onClick={() => cancel.mutate({ params: { path: { job_id: job.id } } })}
            >
              Stop
            </Button>
          </div>
          <p className="mt-3 text-pretty text-body text-ink-2">
            It looks for what is like “{own.name}” in {nameOf(rest.key)} at {clock(rest.start_ms)}.
            You can leave this page and come back.
          </p>
        </div>
      ) : hasResult ? (
        <Result project={project} rest={rest} own={own} />
      ) : (
        <Notice
          tone={job?.state === "failed" ? "bad" : "info"}
          title={job?.state === "failed" ? "The search stopped" : "The search was stopped"}
          className="max-w-2xl"
        >
          {job?.error ?? "Start it again from the recording."}
        </Notice>
      )}
    </Page>
  );
}

function Result({ project, rest, own }: { project: Project; rest: Rest; own: SchemaClass }) {
  const { kept, found } = rest;
  const [taken, setTaken] = useState(kept?.taken ?? Math.min(rest.likely, found));
  const [without, setWithout] = useState<ReadonlySet<number>>(new Set(kept?.without));
  const [jobId, setJobId] = useState<string>();
  const job = useJob(jobId, (done) => {
    setJobId(undefined);
    const { places } = (done.result ?? {}) as { places?: number };
    if (done.state === "failed") toastError(new Error(done.error ?? "Nothing was suggested"));
    else toast(places ? `${plural(places, "place")} suggested` : "Nothing of it is suggested now");
    void refresh(
      "/projects/{project_id}/rest",
      "/projects/{project_id}/tasks/query",
      "/projects/{project_id}",
      "/projects/{project_id}/first-pass",
    );
  });
  const keep = api.useMutation("post", "/projects/{project_id}/rest/keep", {
    onSuccess: ({ id }) => setJobId(id),
    onError: toastError,
  });
  const isBusy = keep.isPending || !!jobId;
  const left = [...without].filter((n) => n < taken);
  const number = taken - left.length;
  const start = (taken: number) =>
    !isBusy &&
    keep.mutate({
      params: { path: { project_id: project.id } },
      body: { taken, without: left.filter((n) => n < taken) },
    });
  const move = (by: number) =>
    setTaken((n) => Math.max(0, Math.min(found, n + by * Math.max(1, Math.round(n / 20)))));
  const toggle = (n: number) =>
    setWithout((now) => {
      const next = new Set(now);
      if (!next.delete(n)) next.add(n);
      return next;
    });
  const group = "In all recordings";
  useShortcuts([
    { keys: ["-", "arrowleft"], label: "Fewer", group, repeat: true, run: () => move(-1) },
    { keys: ["+", "arrowright"], label: "More", group, repeat: true, run: () => move(1) },
    {
      keys: "mod+enter",
      label: "Suggest them",
      group,
      run: () => number > 0 && start(taken),
    },
  ]);

  const best = range(0, Math.min(BEST, taken));
  const last = range(Math.max(best.length, taken - ROW), taken);
  const next = range(taken, Math.min(found, taken + ROW));
  const places = usePlaces(project.id, [...best, ...last, ...next]);
  const shared = { project, rest, own, places, without, toggle };
  return (
    <div className="grid items-start gap-x-10 gap-y-5 lg:grid-cols-[21rem_minmax(0,1fr)]">
      <div className="max-lg:contents lg:sticky lg:top-20 lg:space-y-5">
        <figure className="rounded-md bg-surface p-4 shadow-card">
          <figcaption className="mb-2 flex items-center gap-2">
            <Swatch color={own.color} />
            <span className="font-[580]">{own.name}</span>
            <span className="num ml-auto min-w-0 truncate text-ink-3 text-small">
              {nameOf(rest.key)}, {clock(rest.start_ms)}
            </span>
          </figcaption>
          <Shape picture={rest.picture} marks={rest.marks} color={own.color} className="h-32" />
        </figure>
        <p className="num text-pretty text-body text-ink-2">{searched(rest)}</p>
        {found > 0 && (
          <div className="max-lg:sticky max-lg:bottom-5 max-lg:z-10 max-lg:order-last max-lg:rounded-lg max-lg:bg-raised max-lg:p-3 max-lg:shadow-pop max-md:bottom-2">
            <label className="flex items-center gap-3 text-ink-2 text-small">
              Fewer
              <input
                type="range"
                aria-label="How many to suggest"
                aria-valuetext={plural(taken, "place")}
                min={0}
                max={1000}
                value={shareOf(taken, found)}
                disabled={isBusy}
                onChange={(e) => setTaken(countAt(e.target.valueAsNumber, found))}
                className="h-8 min-w-0 flex-1 accent-(--accent) pointer-coarse:h-11"
              />
              More
            </label>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <Tooltip
                content="They become suggestions in their recordings, and people check them"
                keys="mod+enter"
              >
                <Button
                  variant="primary"
                  disabled={!number}
                  loading={isBusy}
                  onClick={() => start(taken)}
                >
                  Suggest {plural(number, "place")}
                </Button>
              </Tooltip>
              {left.length > 0 && (
                <span className="num text-ink-3 text-small">{count(left.length)} left out</span>
              )}
            </div>
          </div>
        )}
        {job && isRunning(job) && <JobProgress job={job} />}
        {kept && !isBusy && (
          <Notice
            tone="info"
            title={`${plural(kept.places, "place")} in ${plural(kept.recordings, "recording")} ${kept.places === 1 ? "is" : "are"} suggested`}
          >
            <p>
              Whoever opens these recordings sees them and keeps, moves or deletes each.
              {kept.taken_by_others > 0 &&
                ` ${plural(kept.taken_by_others, "recording")} got none, because somebody took ${kept.taken_by_others === 1 ? "it" : "them"} in the meantime.`}
            </p>
            <div className="mt-2 flex flex-wrap gap-2">
              <ButtonLink size="sm" to={tasksAt(project.id, { origin: kept.origin })}>
                Show the recordings
              </ButtonLink>
              <Button size="sm" variant="ghost" onClick={() => start(0)}>
                Take them back
              </Button>
            </div>
          </Notice>
        )}
      </div>
      <div className="min-w-0 space-y-9 max-lg:mt-4">
        {!found && (
          <Empty title="Nothing looks like it">
            No open recording has anything on these channels that is like this label.
          </Empty>
        )}
        <Places title="The most alike" ns={best} {...shared} />
        <Places
          title={last.length < ROW ? "And these" : `The ${ROW} least alike of those you suggest`}
          ns={last}
          {...shared}
        />
        <Places
          title={taken ? "Left out: the next ones" : "Left out: the most alike"}
          ns={next}
          {...shared}
          isOut
        />
      </div>
    </div>
  );
}

function Places({
  title,
  ns,
  isOut = false,
  places,
  project: _,
  rest,
  own,
  without,
  toggle,
}: {
  title: string;
  ns: number[];
  isOut?: boolean;
  places: ReadonlyMap<number, Place>;
  project: Project;
  rest: Rest;
  own: SchemaClass;
  without: ReadonlySet<number>;
  toggle: (n: number) => void;
}) {
  if (!ns.length) return null;
  return (
    <section>
      <h2 className="mb-3 font-[620] text-heading">{title}</h2>
      <ul className="grid grid-cols-2 gap-3 sm:grid-cols-[repeat(auto-fill,minmax(12.5rem,1fr))]">
        {ns.map((n) => {
          const place = places.get(n);
          const isLeftOut = without.has(n);
          if (!place) return <Skeleton key={n} className="h-32 rounded-md" />;
          const name = `${nameOf(place.key)}, ${clock(place.start_ms)}`;
          return (
            <li key={n} className="relative rounded-md bg-surface shadow-card">
              <Link
                to={`/tasks/${place.task_id}?at=${place.start_ms}`}
                className={cn(
                  "block rounded-md p-3 transition-colors hover:bg-hover",
                  (isOut || isLeftOut) && "opacity-60",
                )}
              >
                <Shape
                  picture={place.picture}
                  marks={rest.marks}
                  color={own.color}
                  className="h-20"
                />
                <span
                  className={cn(
                    "num mt-2 block truncate pr-7 text-small",
                    isLeftOut && "line-through",
                  )}
                >
                  {name}
                </span>
              </Link>
              {!isOut && (
                <Tooltip content={isLeftOut ? "Suggest it after all" : "Leave this one out"}>
                  <button
                    type="button"
                    aria-label={`Leave out ${name}`}
                    aria-pressed={isLeftOut}
                    onClick={() => toggle(n)}
                    className="absolute right-0.5 bottom-0.5 grid size-8 place-items-center rounded-sm text-ink-3 hover:bg-hover hover:text-ink pointer-coarse:size-11"
                  >
                    {isLeftOut ? (
                      <RotateCcw className="size-4" aria-hidden />
                    ) : (
                      <X className="size-4" aria-hidden />
                    )}
                  </button>
                </Tooltip>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** Asks for the places with these numbers, and for what is next to them. */
function usePlaces(projectId: string, ns: number[]): ReadonlyMap<number, Place> {
  const pages = [...new Set(ns.map((n) => Math.floor(n / PAGE)))];
  return useQueries({
    queries: pages.map((page) => ({
      ...api.queryOptions("get", "/projects/{project_id}/rest/places", {
        params: { path: { project_id: projectId }, query: { first: page * PAGE, limit: PAGE } },
      }),
      placeholderData: keepPreviousData,
      staleTime: Number.POSITIVE_INFINITY,
    })),
    combine: (all) => new Map(all.flatMap(({ data }) => data ?? []).map((p) => [p.n, p])),
  });
}

/** What was searched and what was not, in sentences. */
function searched({ recordings, busy, without, unread, found, likely, ...rest }: Rest): string {
  const says = [`${plural(recordings, "open recording")} searched.`];
  if (found)
    says.push(
      likely
        ? `${plural(likely, "place")} ${likely === 1 ? "is" : "are"} likely the same.`
        : "Nothing is likely the same. What comes closest is shown.",
    );
  if (rest.count > found)
    says.push(`The ${count(found)} most alike of ${count(rest.count)} are here.`);
  if (busy) says.push(`${plural(busy, "recording")} left alone: finished or in use.`);
  if (without) says.push(`${plural(without, "recording")} without these channels.`);
  if (unread) says.push(`${count(unread)} could not be read.`);
  return says.join(" ");
}

const nameOf = (key: string): string => key.slice(key.lastIndexOf("/") + 1);
const range = (from: number, to: number): number[] =>
  Array.from({ length: Math.max(0, to - from) }, (_, i) => from + i);
