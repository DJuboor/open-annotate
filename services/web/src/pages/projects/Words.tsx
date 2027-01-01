/**
 * Trying words for a model that finds things by name: type, see what it finds in some pictures, type
 * again, choose how sure it has to be, and let it run with exactly that.
 */
import { ChevronLeft, Play, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import { api, http, refresh } from "@/api/client";
import { useAddress } from "@/lib/address";
import { cn } from "@/lib/cn";
import { count, plural } from "@/lib/format";
import { PHONE, useMedia } from "@/lib/media";
import { useShortcuts } from "@/lib/shortcuts";
import { isRunning, JobProgress, useJob } from "@/shell/Jobs";
import { useCanInProject, useProject } from "@/shell/project";
import {
  Button,
  ButtonLink,
  Empty,
  LoadError,
  Notice,
  Page,
  Segmented,
  Select,
  Skeleton,
  Swatch,
  TextButton,
  toast,
  toastError,
  Waiting,
} from "@/ui";
import { REFRESH, useItemsForModels } from "./models/rest";
import type { ProjectModels } from "./models/Trial";
import { askingOf, roundsOf } from "./models/wordings/asking";
import { type Alone, Classes, COLUMNS, fieldOf, NewClass } from "./models/wordings/Classes";
import { changed, useWordings } from "./models/wordings/draft";
import { Large, Pictures } from "./models/wordings/Pictures";
import { Runs, useRuns } from "./models/wordings/Runs";
import { ENOUGH_FINISHED, type Picture, type Results, useResults } from "./models/wordings/results";

type Model = ProjectModels["models"][number];

export default function Words() {
  const project = useProject();
  const allowed = useCanInProject("project.manage");
  const isImage = project.modality === "image";
  const params = { params: { path: { project_id: project.id } } };
  const enabled = allowed && isImage;
  const models = api.useQuery("get", "/projects/{project_id}/models", params, { enabled });
  const pictures = api.useQuery("get", "/projects/{project_id}/words/pictures", params, {
    enabled,
    staleTime: Number.POSITIVE_INFINITY, // the numbers would jump while somebody tries words
  });
  const { one } = useAddress();
  const able = models.data?.models.filter((m) => m.takes_words) ?? [];
  const model =
    able.find((m) => m.id === one("model")) ?? able.find((m) => m.kind === "http") ?? able[0];
  const error = models.error ?? pictures.error;

  if (!allowed || !isImage) {
    return (
      <Page title="Words for models">
        <Empty title={isImage ? "You cannot use models here" : "Words are tried on pictures"}>
          {isImage
            ? "Somebody who manages this project decides what models look for."
            : "This works in projects with pictures."}
        </Empty>
      </Page>
    );
  }
  if (error && !(models.data && pictures.data)) {
    return (
      <Page title="Words for models">
        <LoadError
          error={error}
          retry={() => void Promise.all([models.refetch(), pictures.refetch()])}
        />
      </Page>
    );
  }
  if (!models.data || !pictures.data) {
    return (
      <Page title="Words for models" width="fluid">
        <Waiting>
          <div className="grid gap-8 lg:grid-cols-[25rem_1fr]">
            <Skeleton className="h-96 rounded-lg" />
            <Skeleton className="h-[70vh] rounded-lg max-lg:hidden" />
          </div>
        </Waiting>
      </Page>
    );
  }
  if (!model || !pictures.data.pictures.length) {
    return (
      <Page title="Words for models">
        {model ? (
          <Empty
            title="There is no picture yet"
            action={
              <ButtonLink to={`/projects/${project.id}/settings/general`}>Add pictures</ButtonLink>
            }
          >
            Words are tried on 50 pictures of this project.
          </Empty>
        ) : (
          <Empty
            title="No model here finds things by words"
            action={
              <ButtonLink variant="primary" to="/settings/models?model=new">
                Connect a model
              </ButtonLink>
            }
          >
            A detector such as the one in the model server of OpenAnnotate looks for whatever you
            type.
          </Empty>
        )}
      </Page>
    );
  }
  return <Trying key={model.id} model={model} able={able} pictures={pictures.data.pictures} />;
}

function Trying({ model, able, pictures }: { model: Model; able: Model[]; pictures: Picture[] }) {
  const project = useProject();
  const isPhone = useMedia(PHONE);
  const { set } = useAddress();
  const wordings = useWordings(project);
  const { classes } = wordings;
  const stored = project.workflow.limits?.[model.id];
  const mine = wordings.limits[model.id];
  const limits = useMemo(() => ({ ...stored, ...mine }), [stored, mine]);
  const asking = askingOf(project.id, model.id);
  const ids = useMemo(() => pictures.map((p) => p.task_id), [pictures]);
  useEffect(() => asking.want(roundsOf(classes), ids), [asking, classes, ids]);
  useEffect(() => () => asking.want([], []), [asking]);
  const results = useResults(asking, pictures, classes, limits);

  const [pinned, setPinned] = useState<Alone | null>(null);
  const [pointed, setPointed] = useState<Alone | null>(null);
  const [at, setAt] = useState(0);
  const [isLarge, setLarge] = useState(false);
  const first = useRef<HTMLInputElement>(null);
  const isThere = (a: Alone | null) => classes.some((c) => c.id === a?.id);
  const alone = [
    pointed,
    pinned ?? (isPhone && classes[0] ? { id: classes[0].id, word: null } : null),
  ].find(isThere);
  const now = classes.findIndex((c) => c.id === pinned?.id);

  const move = (by: number) => setAt((n) => Math.min(pictures.length - 1, Math.max(0, n + by)));
  const choose = (n: number) => {
    const next = classes[n];
    if (!next) return;
    setPinned({ id: next.id, word: null });
    document
      .querySelector(`[data-class="${CSS.escape(next.id)}"]`)
      ?.scrollIntoView({ block: "nearest" });
  };
  const shift = (by: number) => {
    const n = Math.max(0, now);
    const c = classes[n];
    if (!c) return;
    const next = Math.round((results.classes[n]!.limit + by) * 100) / 100;
    wordings.setLimit(model.id, c.id, Math.min(0.9, Math.max(0.1, next)));
    if (now < 0) choose(0);
  };
  const run = useRun(model, wordings, results);
  const group = "Words for models";
  useShortcuts([
    { keys: ["arrowright", "l"], label: "Next picture", group, repeat: true, run: () => move(1) },
    {
      keys: ["arrowleft", "h"],
      label: "Previous picture",
      group,
      repeat: true,
      run: () => move(-1),
    },
    {
      keys: "space",
      label: isLarge ? "All pictures" : "Larger picture",
      group,
      when: () => document.activeElement?.tagName !== "BUTTON" || isLarge,
      run: () => setLarge(!isLarge),
    },
    {
      keys: ["arrowdown", "j"],
      label: "Next class",
      group,
      repeat: true,
      run: () => choose(now + 1),
    },
    {
      keys: ["arrowup", "k"],
      label: "Class before",
      group,
      repeat: true,
      run: () => choose(Math.max(0, now - 1)),
    },
    {
      keys: "w",
      label: "Another wording",
      group,
      run: () => {
        const c = classes[Math.max(0, now)];
        (c ? fieldOf(c.id) : first.current)?.focus();
      },
    },
    { keys: "n", label: "Something else to look for", group, run: () => first.current?.focus() },
    ...[0, 1, 2, 3, 4].map((word) => ({
      keys: String(word + 1),
      label: word ? undefined : "Show its first wording alone",
      group,
      run: () => {
        const c = classes[Math.max(0, now)];
        if (!c?.words[word]) return;
        setPinned(
          pinned?.id === c.id && pinned.word === word
            ? { id: c.id, word: null }
            : { id: c.id, word },
        );
      },
    })),
    { keys: "+", label: "It has to be surer", group, repeat: true, run: () => shift(0.05) },
    { keys: "-", label: "It can be less sure", group, repeat: true, run: () => shift(-0.05) },
    { keys: "mod+enter", label: "Run it", group, inFields: true, run: () => run.start() },
    {
      keys: "escape",
      label: isLarge ? "All pictures" : "Show all classes",
      group,
      run: () => (isLarge ? setLarge(false) : setPinned(null)),
    },
  ]);

  const shared = { pictures, classes, results, alone: alone ?? null, at };
  const isFirst = !classes.length;
  const finished = pictures.filter((p) => p.is_finished).length;
  return (
    <Page title="Words for models" width="fluid">
      <div className="grid items-start gap-x-8 gap-y-5 lg:grid-cols-[25.5rem_minmax(0,1fr)]">
        <div className="min-w-0 lg:sticky lg:top-20 lg:flex lg:max-h-[calc(100dvh-9.75rem)] lg:flex-col">
          <div className="flex items-center gap-2">
            <ButtonLink
              to={`/projects/${project.id}/models`}
              size="sm"
              variant="ghost"
              icon={ChevronLeft}
              className="-ml-3"
            >
              Models
            </ButtonLink>
            <span className="flex-1" />
            {able.length > 1 ? (
              <Select
                aria-label="Model"
                size="sm"
                className="w-52"
                value={model.id}
                onChange={(id) => set({ model: id })}
                options={able.map((m) => ({ value: m.id, label: m.name }))}
              />
            ) : (
              <span className="truncate text-ink-3 text-small">{model.name}</span>
            )}
          </div>
          <div className="min-h-0 flex-1 lg:-mx-3 lg:overflow-y-auto lg:px-3">
            {isFirst ? (
              <div className="pt-6 pb-4">
                <h2 className="mb-3 text-balance font-[660] text-title">
                  What should it look for?
                </h2>
                <NewClass wordings={wordings} isFirst field={first} />
                <p className="mt-3 text-pretty text-body text-ink-2">
                  Type a name and press Enter. You see what the model finds in{" "}
                  {plural(pictures.length, "picture")}, and can type again.
                </p>
              </div>
            ) : (
              <>
                <Standing
                  results={results}
                  finished={finished}
                  pictures={pictures.length}
                  hasFailed={asking.failures > 0}
                />
                {isPhone && classes.length > 1 && (
                  <div className="-mx-4 mt-3 overflow-x-auto px-4">
                    <Segmented
                      aria-label="Class"
                      value={alone?.id ?? classes[0]!.id}
                      onChange={(id) => setPinned({ id, word: null })}
                      options={classes.map((c) => ({
                        value: c.id,
                        label: (
                          <>
                            <Swatch color={c.color} /> {c.name}
                          </>
                        ),
                      }))}
                    />
                  </div>
                )}
                <Heads canCompare={results.canCompare} />
                <Classes
                  classes={classes}
                  results={results}
                  wordings={wordings}
                  modelId={model.id}
                  pictures={pictures.length}
                  pinned={isPhone ? (alone ?? null) : pinned}
                  onPin={setPinned}
                  onPoint={setPointed}
                  isPhone={isPhone}
                />
                <div className="mt-3 pb-3">
                  <NewClass wordings={wordings} isFirst={false} field={first} />
                </div>
              </>
            )}
          </div>
          <Progress asking={asking} results={results} pictures={pictures.length} />
          {!isFirst && <Start run={run} />}
        </div>
        <div className="min-w-0">
          {isLarge ? (
            <Large {...shared} onMove={move} onClose={() => setLarge(false)} />
          ) : (
            <Pictures
              {...shared}
              onOpen={(n) => {
                setAt(n);
                setLarge(true);
              }}
            />
          )}
          <Runs runs={run.runs} />
        </div>
      </div>
    </Page>
  );
}

/** What the numbers mean, and how good everything is together. */
function Standing({
  results: { canCompare, choosing, reporting, total },
  finished,
  pictures,
  hasFailed,
}: {
  results: Results;
  finished: number;
  pictures: number;
  hasFailed: boolean;
}) {
  if (!canCompare) {
    return (
      <p className="mt-3 text-pretty text-ink-2 text-small">
        {finished
          ? `People finished only ${finished} of these ${pictures} pictures.`
          : "Nobody has finished one of these pictures."}{" "}
        So you see what each wording finds, but not which one is better. From {ENOUGH_FINISHED}{" "}
        finished pictures on, you see that too.
      </p>
    );
  }
  return (
    <div className="mt-3">
      {total ? (
        <p className="num text-title">
          <span className="font-[680]">{Math.round(total.work)}</span>{" "}
          <span className="text-body text-ink-2">
            of 100 work left for people
            {total.range &&
              `, likely ${Math.round(total.range[0])} to ${Math.round(total.range[1])}`}
          </span>
        </p>
      ) : (
        <p className="text-body text-ink-2 leading-8">
          {hasFailed
            ? "No number yet, because some pictures have no answer"
            : "Asking the model about the pictures…"}
        </p>
      )}
      <p className="mt-1 text-pretty text-ink-3 text-small">
        100 is drawing every box. Correcting one counts half, removing one a fifth. People finished{" "}
        {finished} of these pictures: {choosing} to choose by, and the other {reporting} say how
        good the choice is. Dashed boxes were missed.
      </p>
    </div>
  );
}

const Heads = ({ canCompare }: { canCompare: boolean }) => (
  <div className={cn(COLUMNS, "mt-4 text-ink-3 text-small *:text-right")}>
    <span />
    <span>{canCompare ? "Found" : "Finds"}</span>
    <span>{canCompare ? "Wrong" : "Only it"}</span>
    <span>{canCompare ? "Work" : ""}</span>
  </div>
);

/** How far the model is with the pictures, or why it stopped. */
function Progress({
  asking,
  results,
  pictures,
}: {
  asking: ReturnType<typeof askingOf>;
  results: Results;
  pictures: number;
}) {
  if (asking.failures > 0) {
    return (
      <Notice
        tone="bad"
        className="mt-3"
        title={`${plural(asking.failures, "picture")} got no answer`}
        action={
          <Button size="sm" onClick={() => asking.again()}>
            Ask again
          </Button>
        }
      >
        {asking.problem}
      </Notice>
    );
  }
  const isDone = results.asked === pictures;
  return (
    <div
      role="progressbar"
      aria-label="Pictures asked"
      aria-valuenow={results.asked}
      aria-valuemax={pictures}
      className={cn("mt-2 h-1 rounded-full bg-pressed transition-opacity", isDone && "opacity-0")}
    >
      <div
        className="h-full rounded-full bg-accent transition-[width] duration-300"
        style={{ width: `${(results.asked / pictures) * 100}%` }}
      />
    </div>
  );
}

function useRun(model: Model, wordings: ReturnType<typeof useWordings>, results: Results) {
  const project = useProject();
  const open = useItemsForModels(project.id)?.open;
  const runs = useRuns(project.id);
  const [what, setWhat] = useState<"run" | "keep" | null>(null);
  const last = runs[0];
  const job = useJob(last && isRunning(last as never) ? last.id : null, () =>
    refresh(...REFRESH, "/projects/{project_id}/suggestions", "/projects/{project_id}/evaluations"),
  );
  const path = { project_id: project.id };
  const { classes } = wordings;
  const limits = Object.fromEntries(classes.map((c, n) => [c.id, results.classes[n]!.limit]));
  const words = changed(project, classes);
  const before = project.workflow.limits?.[model.id];
  const isKept =
    !words.length &&
    classes.every((c) => before && Math.abs((before[c.id] ?? -1) - limits[c.id]!) < 0.001);
  const keep = async () => {
    if (isKept) return;
    await http.PUT("/projects/{project_id}/words", {
      params: { path },
      body: { model_connection_id: model.id, classes: words, limits },
    });
    await refresh("/projects/{project_id}");
    wordings.forget();
  };
  const act = async (kind: "run" | "keep") => {
    if (what || !classes.length) return;
    setWhat(kind);
    try {
      await keep();
      if (kind === "keep")
        toast("Kept. Runs and the editor use these words and limits from now on");
      else {
        await http.POST("/projects/{project_id}/suggestions", {
          params: { path },
          body: {
            model_connection_id: model.id,
            class_prompts: Object.fromEntries(
              classes.map((c) => [c.id, c.words.map((w) => w.text)]),
            ),
            limits,
            prioritize: true,
            resume: false,
            finished: false,
            compare: false,
          },
        });
        await refresh(
          "/projects/{project_id}/suggestions",
          "/projects/{project_id}/models",
          "/orgs/{org_id}/jobs",
        );
      }
    } catch (error) {
      toastError(error);
    } finally {
      setWhat(null);
    }
  };
  return {
    ...{ runs, open, isKept, what, last },
    job: job && isRunning(job) ? job : undefined,
    start: () => void (open !== 0 && !job && act("run")),
    keep: () => void act("keep"),
  };
}

/** One button for the run, and one for those who only want the editor to use the words. */
function Start({ run }: { run: ReturnType<typeof useRun> }) {
  const project = useProject();
  const cancel = api.useMutation("post", "/jobs/{job_id}/cancel", { onError: toastError });
  const { job, last, open } = run;
  return (
    <div className="stays mt-2 space-y-2.5 border-t pt-3">
      {job && (
        <div className="flex items-center gap-3">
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
      )}
      {!job && last?.state === "succeeded" && last.origin && (
        <p className="num text-small">
          The last run marked {count(last.labels ?? 0)} things in {count(last.labeled ?? 0)}{" "}
          pictures.{" "}
          <Link
            to={`/projects/${project.id}/models?${new URLSearchParams({ origin: last.origin, look: "all" })}`}
            className="text-accent-ink hover:underline"
          >
            Look at them
          </Link>
          {run.runs.length > 1 && (
            <>
              {" "}
              or{" "}
              <TextButton
                onClick={() => document.getElementById("runs")?.scrollIntoView({ block: "center" })}
              >
                compare it with earlier ones
              </TextButton>
            </>
          )}
        </p>
      )}
      <div className="flex gap-2">
        <Button
          variant="primary"
          icon={Play}
          className="flex-1"
          loading={run.what === "run"}
          disabled={!!job || open === 0 || run.what === "keep"}
          onClick={run.start}
        >
          {open === 0
            ? "No open picture is left"
            : `Run it on ${open === undefined ? "all open pictures" : plural(open, "picture")}`}
        </Button>
        <Button
          disabled={run.isKept || !!run.what}
          loading={run.what === "keep"}
          onClick={run.keep}
        >
          {run.isKept ? "Kept" : "Only keep"}
        </Button>
      </div>
    </div>
  );
}
