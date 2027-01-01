/**
 * Letting a model do the easy part. First what the project learned by itself, then the answers of
 * any model: how often people agree who did not see them, and what it may therefore finish.
 */
import { keepPreviousData } from "@tanstack/react-query";
import { ChevronLeft, FlaskConical, Images, ScanSearch, Type, X } from "lucide-react";
import { useEffect, useState } from "react";
import { Link } from "react-router";
import { api, refresh } from "@/api/client";
import { useAddress } from "@/lib/address";
import { cn } from "@/lib/cn";
import { count, dateTime, plural } from "@/lib/format";
import { isBuiltIn } from "@/pages/settings/models/words";
import { isRunning, type Job, JobProgress, useJob } from "@/shell/Jobs";
import { useCan } from "@/shell/me";
import { type Project, useCanInProject, useProject } from "@/shell/project";
import {
  Button,
  ButtonLink,
  Cover,
  Empty,
  LoadError,
  Notice,
  Page,
  Panel,
  Section,
  Select,
  Setting,
  Skeleton,
  Spinner,
  Thumb,
  toastError,
  Waiting,
} from "@/ui";
import { Blocks } from "./models/Blocks";
import { Check } from "./models/Check";
import { Comparing } from "./models/Comparing";
import { Differences } from "./models/Differences";
import { Flow, type Step } from "./models/Flow";
import { ForPeople } from "./models/ForPeople";
import { FromCode } from "./models/FromCode";
import { Judge } from "./models/Judge";
import { LearnedModel, Pupils } from "./models/LearnedModel";
import { HowGood, Look } from "./models/Look";
import { isShown, useLearned } from "./models/learning";
import { OneOfThem } from "./models/OneOfThem";
import { REFRESH, useKept, useRest } from "./models/rest";
import { Stand } from "./models/Stand";
import { type ProjectModels, Trial } from "./models/Trial";
import { Trust } from "./models/Trust";
import { useTraining } from "./models/training/data";
import { Training } from "./models/training/Training";
import {
  ended,
  type FirstPass,
  GOALS,
  hasObjects,
  isShownToPeople,
  runOf,
  sure,
} from "./models/words";
import { checkable } from "./objects/checkable";
import { useTasks } from "./tasks/data";
import { items, things } from "./workflow";

export default function Models() {
  const project = useProject();
  const path = { project_id: project.id };
  const { one, set, openPanel, closePanel } = useAddress();
  const allowed = useCanInProject("project.manage");
  const models = api.useQuery(
    "get",
    "/projects/{project_id}/models",
    { params: { path } },
    { enabled: allowed, refetchInterval: 15_000 },
  );
  const job = useLastJob(models.data?.job);
  const origins = api.useQuery(
    "get",
    "/projects/{project_id}/evaluations",
    { params: { path } },
    // The first answers of a new run show while it works.
    { enabled: allowed, refetchInterval: isRunning(job) ? 3000 : false },
  );

  const learned = useLearned(project.id, allowed);
  const training = useTraining(project.id, allowed && project.modality === "image");

  if (!allowed) {
    return (
      <Page title="Models">
        <Empty title="You cannot use models here">
          Somebody who manages this project decides what models do in it.
        </Empty>
      </Page>
    );
  }
  const error = models.error ?? origins.error ?? learned.error ?? training.error;
  const isComplete = !!training.data || project.modality !== "image";
  if (!models.data || !origins.data || !learned.data || !isComplete) {
    return (
      <Page title="Models">
        {error ? (
          <LoadError
            error={error}
            retry={() =>
              void Promise.all(
                [models, origins, learned, ...(isComplete ? [] : [training])].map((q) =>
                  q.refetch(),
                ),
              )
            }
          />
        ) : (
          <Loading />
        )}
      </Page>
    );
  }
  const here = models.data;
  // The one that is always there is no reason to speak of models where it cannot help.
  const hasModels = here.models.some((m) => !isBuiltIn(m) || !m.problem);
  const trained = training.data?.possible ? training.data : null;
  // What a trained model said to find out how good it is helps nobody with labeling.
  const checks = new Set(trained?.models.map((m) => m.origin));
  const all = origins.data
    .filter((o) => !checks.has(o.origin))
    .toSorted((a, b) => b.last_at.localeCompare(a.last_at));
  // How good a trained model is stands above, so its runs show only when somebody asks for one.
  const names = new Set(trained?.models.map((m) => m.name));
  const runs = all.filter((o) => !names.has(runOf(o.origin).name));
  const origin = all.find((r) => r.origin === one("origin"))?.origin ?? runs[0]?.origin;
  const isAbove = isRunning(job) && job?.id === trained?.labeling?.id;
  const started = () => set({ try: null, origin: null, sure: null });
  const own = isShown(learned.data, !!project.label_schema.classes?.length) ? learned.data : null;
  const leads = !!own || !!trained;
  if (origin && one("look") !== null) return <Looking origin={origin} />;
  if ((origin || leads) && one("try") !== null) {
    return (
      <Page title="Try a model">
        <Button
          size="sm"
          variant="ghost"
          icon={ChevronLeft}
          className="-ml-3 mb-3"
          onClick={() => closePanel({ try: null })}
        >
          Models
        </Button>
        {hasModels ? <Trial here={here} onStarted={started} /> : <NothingConnected />}
      </Page>
    );
  }
  return (
    <Page title="Models">
      {trained && <Training found={trained} />}
      {trained && own && <div className="mt-14 border-t pt-10" />}
      {own && (
        <LearnedModel
          found={own}
          below={origin ? (runOf(origin).name === OWN ? "own" : "other") : undefined}
        />
      )}
      {own && <Pupils found={own} models={here.models} />}
      {origin && (
        <div
          className={cn("mb-7 flex flex-wrap items-center gap-2", leads && "mt-14 border-t pt-10")}
        >
          {runs.length > 1 ? (
            <Select
              aria-label="Whose answers"
              className="w-72 max-sm:w-full"
              value={origin}
              onChange={(v) => set({ origin: v, sure: null })}
              options={runs.map((r) => ({
                value: r.origin,
                label: titleOf(r.origin),
                description: plural(r.task_count, "item"),
              }))}
            />
          ) : (
            <h2 className="truncate font-[620] text-heading max-sm:basis-full">
              {titleOf(origin)}
            </h2>
          )}
          <span className="flex-1 max-sm:hidden" />
          {here.models.some((m) => m.takes_words) && (
            <ButtonLink size="sm" icon={Type} to={`/projects/${project.id}/models/words`}>
              Words and limits
            </ButtonLink>
          )}
          <Button size="sm" icon={Images} onClick={() => openPanel({ look: "all" })}>
            Look at its answers
          </Button>
          {!leads && (
            <Button size="sm" icon={FlaskConical} onClick={() => openPanel({ try: "1" })}>
              Try a model
            </Button>
          )}
        </div>
      )}
      {job && !isAbove && (
        <div className={cn(leads && !origin && "mt-10 empty:hidden")}>
          <LastJob job={job} here={here} />
        </div>
      )}
      {origin ? (
        <Run key={origin} origin={origin} here={here} isBusy={isRunning(job)} />
      ) : isRunning(job) && !isAbove ? (
        <Flow steps={promise(project)} at={0} />
      ) : leads ? null : hasModels ? (
        <>
          <Flow steps={promise(project)} at={0} className="mb-12" />
          <Trial here={here} onStarted={started} />
        </>
      ) : (
        <NothingConnected />
      )}
      {!own && <Pupils found={learned.data} models={here.models} />}
      {leads && !isRunning(job) && (
        <OtherWays isConnected={hasModels} canTakeWords={here.models.some((m) => m.takes_words)} />
      )}
      <Blocks />
      {!leads && !isRunning(job) && (
        <p className="mt-10 text-body text-ink-2">
          Did your own model answer already?{" "}
          <Link
            to={`/projects/${project.id}/export/import`}
            className="text-accent-ink hover:underline"
          >
            Bring in a file with its predictions
          </Link>
        </p>
      )}
    </Page>
  );
}

/** Where answers can come from, besides what the project learned by itself. */
function OtherWays({ isConnected, canTakeWords }: { isConnected: boolean; canTakeWords: boolean }) {
  const project = useProject();
  const mayConnect = useCan("integrations.manage");
  const { openPanel } = useAddress();
  return (
    <Section title="Other models">
      <Panel>
        <Setting
          title="A model that already knows the answers"
          description={
            isConnected || mayConnect
              ? `It can answer before people have done anything. You see how ${hasObjects(project) ? "good it is" : "often it is right before it finishes an item"}.`
              : "It can answer before people have done anything. An owner of your organization can connect one."
          }
        >
          {isConnected ? (
            <Button icon={FlaskConical} onClick={() => openPanel({ try: "1" })}>
              Try a model
            </Button>
          ) : (
            mayConnect && <ButtonLink to="/settings/models?model=new">Connect a model</ButtonLink>
          )}
        </Setting>
        {canTakeWords && (
          <Setting
            title="Words that a model looks for"
            description="Type names, see what it finds in 50 pictures, and let it run with those that work."
          >
            <ButtonLink icon={Type} to={`/projects/${project.id}/models/words`}>
              Try words
            </ButtonLink>
          </Setting>
        )}
        <Setting
          title="Predictions in a file"
          description="What your own model said somewhere else is compared with people in the same way."
        >
          <ButtonLink to={`/projects/${project.id}/export/import`}>Bring in a file</ButtonLink>
        </Setting>
      </Panel>
    </Section>
  );
}

/** The name under which the project's own model answers, see learned.py. */
const OWN = "The model of this project";

const titleOf = (origin: string): string => {
  const { name, at } = runOf(origin);
  return at ? `${name}, ${dateTime(at)}` : name;
};

const Loading = () => (
  <Waiting>
    <Skeleton className="h-1 w-full" />
    <div className="mt-14 grid gap-14 lg:grid-cols-[25rem_1fr]">
      <Skeleton className="h-44" />
      <Skeleton className="h-96 rounded-lg" />
    </div>
  </Waiting>
);

/** What will happen, for those who have not begun. */
const promise = (project: Project): Step[] =>
  hasObjects(project) && project.modality === "volume"
    ? [
        { name: "The model suggests", note: "It outlines what it knows on every slice" },
        { name: "People correct it", note: "They start from its outlines" },
        {
          name: "You see how good it is",
          note: "In scans that people labeled without seeing them",
        },
      ]
    : hasObjects(project)
      ? [
          { name: "The model suggests", note: "It labels a few items first" },
          { name: "People label", note: "The same items, without seeing its labels" },
          {
            name: "You see how good it is",
            note: "And choose whether people start from its labels",
          },
        ]
      : [
          { name: "The model suggests", note: "It answers a few items first" },
          { name: "People check", note: "They answer the same items without seeing what it said" },
          { name: "You choose", note: "You see how often it is right, and how sure it must be" },
          { name: "The model finishes", note: "Only what it is sure of. People get the rest" },
        ];

function NothingConnected() {
  const project = useProject();
  const mayConnect = useCan("integrations.manage");
  return (
    <>
      <div className="grid items-center gap-x-16 gap-y-8 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <div className="max-w-xl">
          <h2 className="text-balance font-[660] text-display leading-[1.08]">
            Let a model do the easy part
          </h2>
          <p className="mt-4 text-pretty text-heading text-ink-2">
            {hasObjects(project)
              ? "It labels first, and people correct it. You try it on a few items and see how good it is."
              : "It answers first, and people only look at what it is not sure of. You try it on a few items and see how often it is right before it finishes anything."}
          </p>
          {mayConnect ? (
            <ButtonLink
              size="lg"
              variant="primary"
              to="/settings/models?model=new"
              className="mt-7 max-sm:w-full"
            >
              Connect a model
            </ButtonLink>
          ) : (
            <p className="mt-5 text-body">
              No model is connected. Ask an owner of your organization to connect one.
            </p>
          )}
        </div>
        <Cover
          looks={project.covers}
          modality={project.modality}
          room={5}
          className="h-52 rounded-lg sm:h-80"
        />
      </div>
      <Flow steps={promise(project)} at={0} className="mt-12" />
    </>
  );
}

// --- The last run ------------------------------------------------------------------------

/** Follows a run until it ends, and then reads again what it changed. */
function useLastJob(last: Job | null | undefined): Job | undefined {
  const followed = useJob(last?.id, () =>
    refresh(...REFRESH, "/projects/{project_id}/evaluations"),
  );
  return followed ?? last ?? undefined;
}

function LastJob({ job, here }: { job: Job; here: ProjectModels }) {
  const [hidden, setHidden] = useState<string | null>(null);
  const cancel = api.useMutation("post", "/jobs/{job_id}/cancel", { onError: toastError });
  const result = (job.result ?? {}) as {
    origin?: string;
    failed?: number;
    labeled?: number;
    left_out?: Record<string, number>;
    errors?: { task_id: string; message: string }[];
  };
  if (isRunning(job)) {
    return (
      <div className="mb-8 flex items-center gap-4 rounded-md bg-surface px-4 py-3 shadow-card sm:px-5 sm:py-4">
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
    );
  }
  const failed = result.failed ?? 0;
  const leftOut = Object.entries(result.left_out ?? {});
  if (hidden === job.id || (job.state !== "failed" && !failed && !leftOut.length)) return null;
  const [first] = result.errors ?? [];
  return (
    <Notice
      tone={job.state === "failed" ? "bad" : "warn"}
      title={
        job.state === "failed"
          ? "The last run stopped"
          : failed
            ? `${plural(failed, "item")} got no answer, ${count(result.labeled ?? 0)} did`
            : `${plural(
                leftOut.reduce((sum, [, n]) => sum + n, 0),
                "chat",
              )} left out, ${count(result.labeled ?? 0)} answered`
      }
      className="mb-8"
      action={
        <div className="flex gap-2">
          {here.rest && <GoOn rest={here.rest} />}
          <Button size="sm" variant="ghost" onClick={() => setHidden(job.id)}>
            Dismiss
          </Button>
        </div>
      }
    >
      {(job.error || first) && ended(job.error ?? first?.message ?? "")}
      {job.state === "failed" && " What it answered before that is kept."}
      {!job.error && first && (
        <>
          {" "}
          <Link to={`/tasks/${first.task_id}`} className="text-accent-ink hover:underline">
            Open the first one
          </Link>
        </>
      )}
      {leftOut.length > 0 && (
        <p>
          Not sent, because this model cannot take what is in them:{" "}
          {leftOut.map(([what, n]) => `${count(n)} with ${what}`).join(", ")}. People answer these.
        </p>
      )}
    </Notice>
  );
}

/** Finishes the last run, as it was asked for. */
function GoOn({ rest }: { rest: NonNullable<ProjectModels["rest"]> }) {
  const project = useProject();
  const run = api.useMutation("post", "/projects/{project_id}/suggestions", {
    onSuccess: () => refresh("/projects/{project_id}/models", "/orgs/{org_id}/jobs"),
    onError: toastError,
  });
  return (
    <Button
      size="sm"
      loading={run.isPending}
      onClick={() => run.mutate({ params: { path: { project_id: project.id } }, body: rest })}
    >
      {rest.limit ? `Go on with the other ${count(rest.limit)}` : "Go on"}
    </Button>
  );
}

// --- What a model said, and what that is worth -------------------------------------------

function useFirstPass(origin: string) {
  const project = useProject();
  const { one } = useAddress();
  const goal = GOALS.find((g) => String(g) === one("goal")) ?? 0.95;
  const kept = useKept();
  const query = api.useQuery(
    "get",
    "/projects/{project_id}/first-pass",
    { params: { path: { project_id: project.id }, query: { origin, goal, blind_percent: kept } } },
    {
      // People answer while somebody looks at this.
      refetchInterval: (q) => (q.state.data?.refreshing ? 1500 : 6000),
      placeholderData: keepPreviousData,
    },
  );
  return { goal, ...query };
}

function Looking({ origin }: { origin: string }) {
  return <Look origin={origin} found={useFirstPass(origin).data} />;
}

function Run({ origin, here, isBusy }: { origin: string; here: ProjectModels; isBusy: boolean }) {
  const project = useProject();
  const { data, error, refetch, goal } = useFirstPass(origin);
  if (error && !data) return <LoadError error={error} retry={refetch} />;
  if (!data) return <Loading />;
  const model = here.models.find((m) => m.name === runOf(origin).name);
  const marks = hasObjects(project);
  if (!data.computed_at) {
    return (
      <>
        <Flow steps={promise(project)} at={isBusy ? 0 : 1} className="mb-10" />
        {!isBusy && (
          <p className="mb-6 flex items-center gap-2.5 text-heading">
            <Spinner className="shrink-0 text-ink-3" />
            Comparing its answers with those of people. This can take a minute.
          </p>
        )}
        <SoFar origin={origin} />
      </>
    );
  }
  const shared = { found: data, model, isBusy };
  return (
    <>
      {data.refresh_error && (
        <Notice tone="warn" className="mb-6" title="These numbers are not up to date">
          {data.refresh_error}
        </Notice>
      )}
      {marks ? (
        <Flow
          steps={helping(data, isShownToPeople(project))}
          at={data.open + data.unanswered ? 1 : data.compared ? 3 : 2}
          className="mb-10"
        />
      ) : (
        <Flow steps={finishing(data)} at={stepOf(data)} className="mb-10" />
      )}
      {data.lacking.length > 0 && runOf(origin).name !== OWN && (
        <Notice tone="warn" title="It left questions open" className="mb-10">
          <ul className="num">
            {data.lacking.map((q) => (
              <li key={q.class_id}>
                {q.name}: no answer to {count(q.count)} of {count(data.suggested)}
              </li>
            ))}
          </ul>
        </Notice>
      )}
      {data.check && (
        <div className="mb-10">
          <Check found={data} goal={goal} isBusy={isBusy} />
        </div>
      )}
      {marks ? (
        <Objects {...shared} />
      ) : data.points.length ? (
        <Trust {...shared} goal={goal} />
      ) : (
        <Unknown {...shared} />
      )}
      <Judge found={data} />
      {!marks && <Differences found={data} />}
      {runOf(origin).name !== OWN && <ForPeople />}
      <FromCode modelId={model?.id} origin={origin} />
    </>
  );
}

/** What it answered last, while there is nothing to say yet about how good that is. */
function SoFar({ origin }: { origin: string }) {
  const project = useProject();
  const tasks = useTasks(project.id, { origin });
  const rows = tasks.data?.pages[0]?.items ?? [];
  const { refetch } = tasks;
  useEffect(() => {
    const timer = setInterval(() => void refetch(), 3000);
    return () => clearInterval(timer);
  }, [refetch]);
  return (
    <ul className="grid grid-cols-3 gap-1.5 sm:grid-cols-6 lg:grid-cols-8">
      {rows.slice(0, 40).map((t) => (
        <li key={t.id}>
          <Link
            to={{ search: `?${new URLSearchParams({ origin, look: "all", at: t.id })}` }}
            aria-label={`What it said about ${t.item_key}`}
            className="block animate-fade rounded-[9px]"
          >
            <Thumb item={{ ...t, modality: project.modality }} className="aspect-4/3 w-full" />
          </Link>
        </li>
      ))}
    </ul>
  );
}

const finishing = (found: FirstPass): Step[] => [
  {
    name: "The model suggests",
    note: found.unanswered
      ? `${count(found.suggested)} answered, ${count(found.unanswered)} to go`
      : `${count(found.suggested)} answered`,
  },
  { name: "People check", note: `${count(found.compared)} answered without seeing what it said` },
  {
    name: "You choose",
    note: found.check
      ? `It has to be ${sure(found.check.min_confidence)} sure or more`
      : found.best
        ? "How sure it must be to finish one"
        : found.compared < found.needed
          ? `When ${count(found.needed)} are compared`
          : "It is not good enough yet",
  },
  {
    name: "The model finishes",
    note: found.finished ? `${count(found.finished)} so far` : "Only what it is sure of",
  },
];

/** Which step is next: measuring as long as nothing is certain, then choosing, then the rest. */
function stepOf(found: FirstPass): number {
  if (found.finished > 0) return found.open + found.unanswered > 0 ? 3 : 4;
  if (found.compared < found.needed) return 1;
  return 2;
}

const helping = (found: FirstPass, isShown: boolean): Step[] => [
  { name: "The model suggests", note: `${count(found.suggested)} labeled` },
  isShown
    ? { name: "People correct it", note: "They start from its labels" }
    : { name: "People label", note: "Without seeing its labels" },
  {
    name: "You see how good it is",
    note: found.compared ? `${count(found.compared)} compared` : "Nothing is compared yet",
  },
];

interface Props {
  found: FirstPass;
  model?: ProjectModels["models"][number];
  isBusy: boolean;
}

/** Before enough was compared to draw anything. */
function Unknown({ found, model, isBusy }: Props) {
  const project = useProject();
  return (
    <Stand
      before="Compared with people"
      number={count(found.compared)}
      after={`of the ${count(found.needed)} it takes to know how good it is`}
      aside={
        <Cover
          looks={project.covers}
          modality={project.modality}
          room={5}
          className="h-52 rounded-lg lg:h-96"
        />
      }
      action={<Comparing found={found} model={model} isBusy={isBusy} isMain />}
    />
  );
}

/** Projects with things to mark: a model helps there, but never finishes. */
function Objects({ found, model, isBusy }: Props) {
  const project = useProject();
  const rest = useRest(model?.id);
  const isForPeople = isShownToPeople(project) && found.open > 0;
  const canCheck = checkable(project).length > 0 && found.open > 0;
  const more = !!model && found.unanswered > 0;
  return (
    <Stand
      before="Labeled"
      number={count(found.suggested)}
      after={`${things(found.suggested, project.modality)}${isForPeople ? " for people to correct" : ""}`}
      aside={
        <OneOfThem
          origin={found.origin}
          to={() => ({
            search: `?${new URLSearchParams({ origin: found.origin, look: "all" })}`,
          })}
          label="Look at its answers"
        />
      }
      action={
        canCheck || more ? (
          <div className="flex flex-wrap gap-2">
            {canCheck && (
              <ButtonLink
                size="lg"
                variant={more ? "secondary" : "primary"}
                icon={ScanSearch}
                to={`/projects/${project.id}/objects`}
              >
                Check what it found
              </ButtonLink>
            )}
            {more && (
              <Button
                size="lg"
                variant="primary"
                loading={rest.isPending}
                disabled={isBusy}
                onClick={rest.start}
              >
                Let it label the other {items(found.unanswered, project.modality)}
              </Button>
            )}
          </div>
        ) : undefined
      }
    >
      <p className="text-pretty text-body text-ink-2">
        {canCheck
          ? "Check what it marked one by one, across all pictures. That is much quicker than opening each of them, but it does not show what the model missed."
          : "People look at every item here. A model can say how sure it is of what it marked, but not whether it missed something."}
      </p>
      <div>
        <p className="text-pretty text-body">
          {found.compared > 0
            ? `How good these labels are shows in ${plural(found.compared, "item")} that people labeled without seeing them.`
            : "How good these labels are is not known yet: nobody has labeled one of these items without seeing them."}
        </p>
        <HowGood found={found} className="mt-3" />
      </div>
      <Comparing found={found} model={model} isBusy={isBusy} isMain={false} isBrief />
    </Stand>
  );
}
