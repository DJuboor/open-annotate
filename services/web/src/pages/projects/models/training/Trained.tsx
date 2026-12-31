/** A model that was made here: how good it is, and the three things to do with it. */
import { ChevronDown } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router";
import { api } from "@/api/client";
import { count, date, percent, plural } from "@/lib/format";
import { isRunning, JobProgress, useJob } from "@/shell/Jobs";
import { useCanInProject, useProject } from "@/shell/project";
import {
  Button,
  ButtonLink,
  type Column,
  DataTable,
  DownloadLink,
  Notice,
  Panel,
  Section,
  Setting,
  Skeleton,
  Spinner,
  Swatch,
  Thumb,
  toastError,
} from "@/ui";
import { modelLink } from "../../quality/CellSheet";
import { type Alike, eachOf, flatteredInWords } from "../../together";
import { OneOfThem } from "../OneOfThem";
import { useItemsForModels } from "../rest";
import { Stand } from "../Stand";
import { isShownToPeople } from "../words";
import { readAgain } from "./data";
import { Growth } from "./Growth";
import { Program } from "./Program";
import { NoServer, useTrain } from "./Training";
import {
  growth,
  inShares,
  type Trained as Model,
  madeFrom,
  newSince,
  ofTen,
  type Training,
} from "./words";

type Class = NonNullable<Model["score"]>["classes"][number];

export function Trained({ found, newest }: { found: Training; newest: Model }) {
  const project = useProject();
  const { score } = newest;
  const shown = found.best ?? found.worst[0];
  const label = useLabelRest(found, newest);
  const maySeeQuality = useCanInProject("analytics.read");
  const quality =
    newest.origin &&
    `/projects/${project.id}/quality/model?${new URLSearchParams({
      origin: newest.origin,
      confidence: String(score?.min_confidence ?? 0),
    })}`;
  const open = useItemsForModels(project.id)?.open ?? 0;
  const isWorthIt = !!score && score.found > 0 && open > 0;
  const canLabel = isWorthIt && !label.job;
  const done = (label.job?.result ?? {}) as {
    labels?: number;
    labeled?: number;
    origin?: string;
  };
  const hasLabeled = label.job?.state === "succeeded" && !!done.labeled;
  const isShown = isShownToPeople(project);
  const unseen = (
    <>
      People get first what it is least sure of, without seeing what it marked. You can{" "}
      <Link
        to={`/projects/${project.id}/settings`}
        className="text-accent-ink underline-offset-3 hover:underline"
      >
        change that in the settings
      </Link>
      .
    </>
  );
  return (
    <>
      {score ? (
        <Stand
          before={`${newest.name} finds`}
          number={ofTen(score.found)}
          after={
            score.right === null
              ? "objects in pictures it has not seen"
              : `objects in pictures it has not seen, and ${ofTen(score.right)} it finds are right`
          }
          note={
            score.found > 0 &&
            score.alike?.is_much && <Flattered alike={score.alike} found={found} />
          }
          aside={
            <div className="space-y-6">
              {newest.origin && shown && (
                <div>
                  <OneOfThem
                    origin={newest.origin}
                    sure={score.min_confidence}
                    among={{ task_id: shown.id }}
                    to={(t) => modelLink(t, newest.origin!, score.min_confidence)}
                    label="See what it marked and what people marked"
                  />
                  <p className="mt-2.5 text-ink-2 text-small">
                    {found.best ? "What it marked in one of them." : "It got this one wrong."} Open
                    it to see what people marked.
                  </p>
                </div>
              )}
              <Classes classes={score.classes} />
            </div>
          }
          action={
            hasLabeled ? (
              <ButtonLink
                size="lg"
                variant="primary"
                to={`/projects/${project.id}/label`}
                className="max-md:w-full"
              >
                {isShown ? "Correct its labels" : "Label them"}
              </ButtonLink>
            ) : (
              canLabel && (
                <>
                  <Button
                    size="lg"
                    variant="primary"
                    loading={label.isPending}
                    onClick={() => label.start(score.min_confidence)}
                  >
                    Label the other {plural(open, "picture")}
                  </Button>
                  <p className="mt-3 text-pretty text-ink-2 text-small max-md:-mt-4">
                    {isShown
                      ? "People correct what it marked, and get first what it is least sure of."
                      : unseen}
                  </p>
                </>
              )
            )
          }
        >
          {label.job && !hasLabeled && <JobProgress job={label.job} />}
          {hasLabeled && (
            <p className="text-pretty text-body">
              It marked {plural(done.labels ?? 0, "object")} in{" "}
              {plural(done.labeled ?? 0, "picture")}.{" "}
              {isShown ? "People get first what it is least sure of." : unseen}{" "}
              <Link
                to={{
                  search: `?${new URLSearchParams({ origin: done.origin ?? "", look: "all" })}`,
                }}
                className="text-accent-ink hover:underline"
              >
                Look at its answers
              </Link>
            </p>
          )}
          <p className="text-pretty text-body text-ink-2">
            {madeFrom(newest)} Checked on {plural(score.objects, "object")} in{" "}
            {plural(score.pictures, "picture")}: mAP50 {percent(score.ap50)}
            {score.ap !== null && `, mAP ${percent(score.ap)}`}.
          </p>
        </Stand>
      ) : (
        <Checking />
      )}
      <Use model={newest} />
      {found.worst.length > 0 && (
        <Section
          title="What it got wrong"
          description="Sometimes the label was wrong, and not the model. Each opens with both."
          actions={
            maySeeQuality && quality && <ButtonLink to={quality}>See every mistake</ButtonLink>
          }
        >
          <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
            {found.worst.map((t) => (
              <li key={t.id}>
                <Link
                  to={
                    newest.origin
                      ? modelLink(t, newest.origin, score?.min_confidence ?? 0)
                      : `/tasks/${t.id}`
                  }
                  aria-label={`Open ${t.item_key}`}
                  className="block rounded-[9px] transition-opacity hover:opacity-85"
                >
                  <Thumb
                    item={{ ...t, modality: project.modality }}
                    className="aspect-square w-full"
                  />
                </Link>
              </li>
            ))}
          </ul>
        </Section>
      )}
      <Again found={found} />
    </>
  );
}

/** The score is about pictures that it almost knew, with the way to a fair one. */
function Flattered({ alike, found }: { alike: Alike; found: Training }) {
  const train = useTrain();
  const by = found.lesson?.remedy?.by;
  return (
    <Notice tone="warn">
      <p>{flatteredInWords(alike)}</p>
      {by && found.servers.length > 0 && (
        <Button
          size="sm"
          className="mt-3"
          loading={train.isPending}
          onClick={() => train.start(by)}
        >
          Train again with {eachOf(by)} kept together
        </Button>
      )}
    </Notice>
  );
}

const Checking = () => (
  <>
    <p className="mb-6 flex items-center gap-2.5 text-heading">
      <Spinner className="shrink-0 text-ink-3" />
      Finding out how good it is
    </p>
    <Skeleton className="h-64 w-full rounded-lg" />
  </>
);

/** Has the model suggest labels for everything nobody has started, and follows that. */
function useLabelRest(found: Training, model: Model) {
  const project = useProject();
  const run = api.useMutation("post", "/projects/{project_id}/suggestions", {
    onSuccess: () => readAgain(),
    onError: toastError,
  });
  const job = useJob(found.labeling?.id, () => readAgain()) ?? found.labeling;
  return {
    isPending: run.isPending,
    job: job && (isRunning(job) || job.state === "succeeded") ? job : null,
    start: (sure: number) =>
      run.mutate({
        params: { path: { project_id: project.id } },
        body: {
          model_connection_id: model.connection_id,
          prioritize: true,
          resume: false,
          finished: false,
          compare: false,
          min_confidence: sure,
        },
      }),
  };
}

function TakeAlong({ model }: { model: Model }) {
  const project = useProject();
  return (
    <DownloadLink path={`/projects/${project.id}/training/${model.id}/file`} query={{}} size="md">
      Download
    </DownloadLink>
  );
}

/** One of the models, on a line of its own. */
export function OneModel({ model }: { model: Model }) {
  return (
    <Setting
      title={model.name}
      description={`${date(model.created_at)}, from ${plural(model.pictures, "picture")}`}
    >
      <span className="num mr-3 text-body text-ink-2">{inShares(model)}</span>
      <TakeAlong model={model} />
    </Setting>
  );
}

function Use({ model }: { model: Model }) {
  const [open, setOpen] = useState(false);
  return (
    <Section title="Use it elsewhere">
      <Panel>
        <Setting
          title="Take it with you"
          description="A ZIP with the model as ONNX, its classes, and a short Python program that runs it on any computer."
        >
          <TakeAlong model={model} />
        </Setting>
        <div>
          <Setting
            title="Ask it from your own program"
            description="Send a picture to its address, and get the boxes back."
          >
            <Button aria-expanded={open} icon={ChevronDown} onClick={() => setOpen(!open)}>
              {open ? "Hide the code" : "Show the code"}
            </Button>
          </Setting>
          {open && <Program modelId={model.connection_id} />}
        </div>
      </Panel>
    </Section>
  );
}

/** How the models got better, and what a new one would learn from. */
function Again({ found }: { found: Training }) {
  const train = useTrain();
  const fresh = newSince(found);
  const compared = growth(found);
  return (
    <Section title="Make it better">
      {compared.length > 1 && (
        <div className="mb-8">
          <Growth models={compared} />
        </div>
      )}
      <Panel>
        <Setting
          title="Train again"
          description={
            fresh > 0
              ? `${plural(fresh, "more picture")} to learn from since the last time. The new model is checked on the same pictures, so you see what they were worth.`
              : "No new pictures since the last time. It is worth it when labels were corrected, or when the last training was stopped early."
          }
        >
          {found.servers.length > 0 && (
            <Button loading={train.isPending} onClick={() => train.start()}>
              Train again
            </Button>
          )}
        </Setting>
        {found.models.slice(1).map((m) => (
          <OneModel key={m.id} model={m} />
        ))}
      </Panel>
      {found.servers.length === 0 && (
        <div className="mt-6 max-w-xl">
          <NoServer />
        </div>
      )}
    </Section>
  );
}

/** Each class by itself, those that most is known about first. */
function Classes({ classes }: { classes: Class[] }) {
  const project = useProject();
  const [all, setAll] = useState(classes.length <= 12); // a few more are not worth a click
  const colors = new Map(project.label_schema.classes?.map((c) => [c.id, c.color]));
  const rows = classes.toSorted((a, b) => b.objects - a.objects);
  const columns: Column<Class>[] = [
    {
      id: "name",
      header: "Class",
      width: "minmax(8rem,2fr)",
      cell: (c) => (
        <span className="flex min-w-0 items-center gap-2">
          <Swatch color={colors.get(c.id) ?? "var(--ink-4)"} />
          <span className="truncate">{c.name}</span>
        </span>
      ),
    },
    {
      id: "found",
      header: "Finds",
      width: "minmax(4rem,0.7fr)",
      align: "right",
      cell: (c) => percent(c.found),
    },
    {
      id: "right",
      header: "Is right",
      width: "minmax(4.5rem,0.7fr)",
      align: "right",
      cell: (c) => percent(c.right),
    },
    {
      id: "objects",
      header: "Checked",
      width: "minmax(4.5rem,0.7fr)",
      align: "right",
      cell: (c) => count(c.objects),
    },
  ];
  return (
    <>
      <DataTable
        label="How good it is at each class"
        columns={columns}
        rows={all ? rows : rows.slice(0, 10)}
        rowKey={(c) => c.id}
      />
      {!all && (
        <Button size="sm" variant="ghost" className="mt-2" onClick={() => setAll(true)}>
          Show all {count(rows.length)} classes
        </Button>
      )}
    </>
  );
}
