/** Starting a project: three questions, each with an answer to begin with, and what comes of it. */
import { Import, MessagesSquare } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { ApiError, api, refresh, type Schemas } from "@/api/client";
import { useAddress } from "@/lib/address";
import { useMedia } from "@/lib/media";
import { NewFromTable } from "@/pages/datasets/add/FromTable";
import type { Tables } from "@/pages/datasets/add/intake";
import { OtherTables } from "@/pages/datasets/add/OtherTables";
import { FileButtons } from "@/pages/datasets/add/pick";
import { useIntake, useMoveIn } from "@/pages/datasets/add/useIntake";
import { alsoAddTo, useUploads } from "@/pages/datasets/uploads";
import { SamplesButton } from "@/pages/home/Samples";
import { useCan, useOrg } from "@/shell/me";
import {
  Button,
  ButtonLink,
  Empty,
  Field,
  FileDrop,
  type FoundFile,
  Input,
  LoadError,
  Notice,
  Page,
  Skeleton,
  Spinner,
  Waiting,
} from "@/ui";
import { StepPage } from "../steps";
import { filterIn } from "./carried";
import {
  AddTile,
  type Chosen,
  ChosenPart,
  DashedTile,
  DatasetTiles,
  KindSwitch,
  mainKind,
  NothingToLabel,
  SeriesSwitch,
  selectionOf,
  useChosenCount,
  useUsable,
  useUsualSeries,
} from "./DataPicker";
import { answersFromTags, fitsData, isEmpty, schemaFromTags, TAGS, templateFor } from "./new/draft";
import { Preview, useExample } from "./new/Preview";
import { type SchemaChoice, SchemaQuestion, useSchema, useTemplates } from "./new/SchemaQuestion";
import { WorkQuestion } from "./new/WorkQuestion";
import { taking, useCandidates } from "./people";
import { NewTalk } from "./talk/NewTalk";
import { freeName, NEW_WORKFLOW, nounOf, planInWords, things } from "./workflow";

const STEPS = ["Data", "Labels", "People"];

export default function NewProject() {
  const talks = useAddress().one("talk") !== null;
  if (!useCan("project.create"))
    return (
      <Page title="New project" back={{ to: "/projects", label: "Projects" }} width="text">
        <Empty title="Your role cannot start projects">
          Ask somebody who manages projects in this organization.
        </Empty>
      </Page>
    );
  return talks ? <NewTalk /> : <Form />;
}

const kept = new Map<string, Record<string, unknown>>();

/** State that is there again when people left the page and come back to it with Back. */
function useReturning<T>(name: string, first: T) {
  const { key } = useLocation();
  const [value, setValue] = useState<T>(() => (kept.get(key)?.[name] as T | undefined) ?? first);
  useEffect(() => {
    kept.set(key, { ...kept.get(key), [name]: value });
  }, [key, name, value]);
  return [value, setValue] as const;
}

/** What is chosen until somebody chooses: the newest data, and the first template that fits it. */
function useAnswers() {
  const { one } = useAddress();
  const wantedSchema = one("schema");
  const canWrite = useCan("ontology.write");
  const usable = useUsable();
  const { datasets, arrivalOf } = usable;
  const [data, setData] = useReturning<Chosen | null>("data", null);
  const [schema, setSchema] = useReturning<SchemaChoice | null>(
    "schema",
    wantedSchema || !canWrite ? { kind: "existing", id: wantedSchema } : null,
  );

  const sent = datasets?.find((d) => d.id === one("dataset"));
  const filter = sent ? filterIn(one("filter")) : {};
  const first = sent ?? datasets?.[0];
  const kind = filter.modality ?? (first && (mainKind(first) ?? arrivalOf(first.id)?.modality));
  const chosen =
    data ?? (first && kind ? { datasetId: first.id, modality: kind, filter, sample: null } : null);

  const example = useExample(chosen);
  const best = example.data ? templateFor(example.data) : undefined;
  const { templates } = useTemplates(chosen?.modality, best);
  const { data: found } = api.useQuery(
    "post",
    "/datasets/{dataset_id}/items/tags",
    {
      params: { path: { dataset_id: chosen?.datasetId ?? "" } },
      body: { filter: { ...chosen?.filter, modality: chosen?.modality } },
    },
    { enabled: !!chosen },
  );
  const tags = found && found.tags.length > 1 ? found : undefined;
  // One with the answer that the picture of the question shows as chosen.
  const [usual] = tags?.tags[0] ?? [];
  const { data: tagged } = useExample(
    chosen && usual
      ? {
          ...chosen,
          filter: usual.endsWith("/")
            ? { ...chosen.filter, q: usual }
            : { ...chosen.filter, tags: [...(chosen.filter.tags ?? []), usual] },
        }
      : null,
  );
  const dependsOnItem = chosen?.modality === "chat" || chosen?.modality === "volume";
  const isKnown = !dependsOnItem || !example.isPending;
  const fits = (choice: SchemaChoice) =>
    choice.kind === "template"
      ? choice.id === TAGS
        ? !!tags
        : !!templates?.some((t) => t.id === choice.id)
      : choice.kind === "existing" || !chosen || fitsData(choice.schema, chosen.modality);
  // Who has just brought a class for each item in wants to begin with these.
  const hasClasses = !!chosen && arrivalOf(chosen.datasetId)?.hasClasses;
  const usualChoice = (): SchemaChoice => {
    if (hasClasses && tags)
      return { kind: "template", id: TAGS, schema: schemaFromTags(tags, chosen.modality) };
    const [first] = templates!;
    return first
      ? { kind: "template", id: first.id, schema: first.label_schema }
      : { kind: "empty", schema: {} };
  };
  const choice: SchemaChoice | null =
    schema && fits(schema)
      ? schema
      : templates && isKnown && (!hasClasses || found)
        ? usualChoice()
        : null;
  return {
    ...usable,
    chosen,
    setData,
    best,
    templates,
    tags,
    photo: tagged?.thumb_url,
    choice,
    setSchema,
    dataset: datasets?.find((d) => d.id === chosen?.datasetId),
  };
}

function Form() {
  const org = useOrg();
  const go = useNavigate();
  const { one, set } = useAddress();
  const answers = useAnswers();
  const {
    datasets,
    arrivalOf,
    dataset,
    chosen,
    setData,
    best,
    templates,
    tags,
    photo,
    choice,
    setSchema,
  } = answers;
  // A table people have dropped here, or on the home page, until its columns are chosen.
  const [table, setTable] = useState<Tables | null>(useLocation().state?.tables ?? null);
  const [designFirst, setDesignFirst] = useReturning("design", false);
  const [workflow, setWorkflow] = useReturning("workflow", NEW_WORKFLOW);
  const [people, setPeople] = useReturning<string[]>("people", []);
  const [typedName, setTypedName] = useReturning<string | null>("name", null);
  const everybody = useCandidates();
  const { data: projects } = api.useQuery("get", "/orgs/{org_id}/projects", {
    params: { path: { org_id: org.id } },
  });
  const { taken, matching, failed: broken = 0 } = useChosenCount(chosen);
  const upload = useUploads((s) =>
    s.uploads.find((u) => u.datasetId === chosen?.datasetId && u.state !== "finished"),
  );
  const { data: existing } = useSchema(choice?.kind === "existing" ? choice.id : null);
  const version = existing?.latest?.id;
  const fits =
    !chosen || !existing?.latest || fitsData(existing.latest.label_schema, chosen.modality);
  // Everything of a dataset means also what is still on its way.
  const takesAll =
    !!chosen && chosen.sample === null && !Object.keys(chosen.filter).some((k) => k !== "modality");
  const create = api.useMutation("post", "/orgs/{org_id}/projects", {
    onSuccess: (project) => {
      kept.clear();
      if (upload && takesAll) alsoAddTo(upload.datasetId, project.id);
      void refresh(
        "/orgs/{org_id}/projects",
        "/orgs/{org_id}/ontologies",
        "/orgs/{org_id}/invitations",
        "/me/work",
      );
      const design = choice?.kind !== "existing" && designFirst;
      go(design ? `/schemas/${project.ontology.ontology_id}` : `/projects/${project.id}`);
    },
  });
  const pick = (next: Chosen) => {
    setData(next);
    // Other data has other tags.
    if (choice?.kind === "template" && choice.id === TAGS) setSchema(null);
    if (next.datasetId !== chosen?.datasetId) set({ dataset: next.datasetId, filter: null });
  };
  useUsualSeries(chosen, pick);
  const takeAll = (id: string) => {
    setTable(null);
    setData(null);
    set({ dataset: id, filter: null });
  };
  const { take, isTaking, problem } = useIntake(takeAll, setTable, useMoveIn(), true);

  // The other questions are about the data, so without any there is only the first.
  const last = table || (datasets && !chosen) ? 0 : STEPS.length - 1;
  const at = Math.min(Math.max(Number(one("step") ?? 1) - 1, 0), last);
  const onStep = (step: number) => set({ step: step ? String(step + 1) : null }, { push: true });

  const name =
    typedName ?? freeName(dataset?.name ?? "", projects?.map((p) => p.name) ?? []).slice(0, 200);
  // Everything can be left to the designer, but then it has to open.
  const mayBeEmpty = choice?.kind === "empty" && designFirst;
  const missing: [step: number, what: ReactNode] | null = !chosen
    ? [0, "Choose what to label."]
    : taken === 0 && !upload
      ? [0, <NothingToLabel key="nothing" chosen={chosen} failed={broken} />]
      : choice?.kind === "existing" && !choice.id
        ? [1, "Choose a label schema."]
        : !fits
          ? [1, `Choose a label schema for ${things(2, chosen.modality)}.`]
          : choice && choice.kind !== "existing" && !mayBeEmpty && isEmpty(choice.schema)
            ? [1, "Add a class or a question."]
            : !name.trim()
              ? [2, "Give the project a name."]
              : null;
  const waits =
    taken === undefined || taken === 0 || !choice || (choice.kind === "existing" && !version);
  const plan = chosen && taken ? planInWords(taken, chosen.modality, workflow) : null;

  const submit = () => {
    if (!chosen || !choice || missing || waits || create.isPending) return;
    const isTemplate = choice.kind === "template" && choice.id !== TAGS;
    const template = isTemplate ? templates?.find((t) => t.id === choice.id) : undefined;
    create.mutate({
      params: { path: { org_id: org.id } },
      body: {
        name: name.trim(),
        instructions: template?.instructions,
        modality: chosen.modality,
        ...(choice.kind === "existing"
          ? { ontology_version_id: version }
          : { label_schema: choice.schema }),
        workflow:
          tags && choice.kind === "template" && choice.id === TAGS
            ? {
                ...workflow,
                answers_from_tags: answersFromTags(tags, chosen.modality, choice.schema),
              }
            : { ...workflow, shown_fields: template?.shown_fields ?? [] },
        dataset_id: chosen.datasetId,
        items: selectionOf(chosen),
        ...taking(everybody.people, people),
      },
    });
  };
  const failed = create.error instanceof ApiError ? create.error : null;
  const schema: Schemas["LabelSchema"] | null = !choice
    ? null
    : choice.kind === "existing"
      ? (existing?.latest?.label_schema ?? null)
      : choice.schema;

  if (answers.error && !datasets)
    return (
      <Page title="New project" back={{ to: "/projects", label: "Projects" }}>
        <LoadError error={answers.error} retry={answers.refetch} />
      </Page>
    );

  const isLast = at === STEPS.length - 1;
  // What this question lacks. The next one waits for it, and creating waits for all.
  const lacks = datasets && missing && missing[0] <= at ? missing[1] : null;
  const createButton = (
    <Button
      variant={isLast ? "primary" : "secondary"}
      size="lg"
      loading={create.isPending}
      disabled={!!missing || waits}
      onClick={submit}
      className={isLast ? undefined : "max-sm:hidden"}
    >
      Create project
    </Button>
  );
  const isComing = !!upload && !matching && takesAll;
  const note: ReactNode =
    at === 0 && chosen && dataset ? (
      isComing ? (
        <p className="flex items-center gap-2 text-body">
          <Spinner className="text-accent" /> The first files are on their way.
        </p>
      ) : (
        // It stays when nothing matches, because the words that match nothing are typed in it.
        <>
          <ChosenPart chosen={chosen} dataset={dataset} onChange={pick} showOthers />
          {lacks && <div className="mt-1 text-body">{lacks}</div>}
        </>
      )
    ) : lacks ? (
      <div className="text-body">{lacks}</div>
    ) : plan ? (
      <p className="num text-pretty text-body">
        {at === 2 ? `That makes ${plan.work}.` : plan.sentence}
      </p>
    ) : null;

  return (
    <StepPage
      title="New project"
      back={{ to: "/projects", label: "Projects" }}
      actions={
        at === 0 && (
          <div className="flex flex-wrap items-center">
            <SamplesButton />
            <ButtonLink to="/projects/import" variant="ghost" size="sm" icon={Import}>
              <span className="sm:hidden">From another tool</span>
              <span className="max-sm:hidden">Bring a project from another tool</span>
            </ButtonLink>
          </div>
        )
      }
      steps={STEPS}
      at={at}
      onStep={onStep}
      question={
        ["What do you want to label?", "What should people say about it?", "Who does it, and how?"][
          at
        ]!
      }
      preview={
        table ? null : chosen ? (
          <Preview
            key={chosen.datasetId + chosen.modality}
            chosen={chosen}
            schema={schema}
            total={matching ?? 0}
            isArriving={!!upload}
          />
        ) : (
          !datasets && <div className="h-full rounded-md bg-ground" />
        )
      }
      note={note}
      buttons={
        !table &&
        datasets?.length !== 0 && (
          <>
            {at > 0 && (
              <Button size="lg" variant="ghost" onClick={() => onStep(at - 1)}>
                Back
              </Button>
            )}
            {createButton}
            {!isLast && (
              <Button
                size="lg"
                variant="primary"
                disabled={!!lacks || !chosen}
                onClick={() => onStep(at + 1)}
              >
                Continue
              </Button>
            )}
          </>
        )
      }
    >
      {table && (
        <NewFromTable
          key={table.files[0]!.path}
          tables={table}
          onDataset={takeAll}
          onCancel={() => setTable(null)}
        />
      )}
      {at === 0 && !table && (
        <DataQuestion
          {...{ datasets, arrivalOf, chosen, dataset, pick, take, isTaking }}
          problem={problem}
          onTable={(file) => setTable({ files: [file] })}
        />
      )}
      {at > 0 && !(chosen && choice) && <TilesToCome />}
      {at === 1 && chosen && choice && (
        <SchemaQuestion
          modality={chosen.modality}
          tags={tags}
          photo={photo}
          best={best}
          choice={choice}
          onChange={setSchema}
          designFirst={designFirst}
          onDesignFirst={setDesignFirst}
        />
      )}
      {at === 1 && chosen?.modality === "chat" && (
        <p className="mt-8 text-body text-ink-2">
          Should people go on with these conversations themselves?{" "}
          <Link
            to={`/projects/new?talk=talk-compare&dataset=${chosen.datasetId}`}
            className="text-accent-ink underline-offset-3 hover:underline"
          >
            Let them talk with models
          </Link>
        </p>
      )}
      {at === 2 && chosen && choice && (
        <>
          <Field
            label="Name of the project"
            error={failed?.field("name")}
            className="mb-9 max-w-md"
          >
            <Input
              value={name}
              onChange={(e) => setTypedName(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && submit()}
              maxLength={200}
            />
          </Field>
          <WorkQuestion
            one={nounOf(chosen.modality)}
            workflow={workflow}
            onChange={setWorkflow}
            everybody={everybody}
            chosen={people}
            onPeople={setPeople}
          />
        </>
      )}
      {failed && !failed.field("name") && (
        <Notice tone="bad" title="The project was not created" className="mt-6">
          {failed.message}
        </Notice>
      )}
    </StepPage>
  );
}

const TilesToCome = () => (
  <Waiting>
    <div className="grid grid-cols-2 gap-5 sm:grid-cols-3">
      {[0, 1, 2, 3, 4, 5].map((i) => (
        <Skeleton key={i} className="aspect-4/3 h-auto rounded-md" />
      ))}
    </div>
  </Waiting>
);

/** Datasets as pictures, and files that become one. */
function DataQuestion({
  datasets,
  arrivalOf,
  chosen,
  dataset,
  pick,
  take,
  isTaking,
  problem,
  onTable,
}: {
  problem: string | null;
  onTable: (table: FoundFile) => void;
  take: (files: FoundFile[]) => void;
  isTaking: boolean;
  pick: (chosen: Chosen) => void;
  chosen: Chosen | null;
} & Pick<ReturnType<typeof useAnswers>, "datasets" | "arrivalOf" | "dataset">) {
  const canAdd = useCan("data.write");
  if (!datasets) return <TilesToCome />;
  const { left = [], tables = [], about = [] } = (chosen && arrivalOf(chosen.datasetId)) ?? {};
  const notes = (
    <>
      {problem && (
        <Notice tone="bad" title="Nothing here can be labeled" className="mb-6">
          {problem}
        </Notice>
      )}
      {left.length + tables.length + about.length > 0 && (
        <Notice tone={left.length + tables.length ? "warn" : "info"} className="mb-6">
          {left.length > 0 && <p>{left.join(". ")}.</p>}
          <OtherTables tables={tables} about={about} onOpen={onTable} />
        </Notice>
      )}
    </>
  );
  const none = !datasets.length;
  return (
    <FileDrop page disabled={!canAdd} onFiles={take}>
      {notes}
      {none ? (
        <Beginning canAdd={canAdd} isTaking={isTaking} take={take} />
      ) : (
        <>
          <DatasetTiles
            datasets={datasets}
            arrivalOf={arrivalOf}
            chosen={chosen?.datasetId}
            onPick={(d) =>
              pick({
                datasetId: d.id,
                modality: mainKind(d) ?? arrivalOf(d.id)!.modality,
                filter: {},
                sample: null,
              })
            }
            lead={
              <>
                {canAdd && <AddTile take={take} isTaking={isTaking} />}
                <TalkTile />
              </>
            }
          />
          {chosen && <KindSwitch dataset={dataset} chosen={chosen} onChange={pick} />}
          {chosen && <SeriesSwitch chosen={chosen} onChange={pick} />}
        </>
      )}
    </FileDrop>
  );
}

/** A way to label that needs no data: people and models make it. */
const TalkTile = () => (
  <Link to="/projects/new?talk=talk-compare" className="group min-w-0">
    <DashedTile
      icon={<MessagesSquare className="size-7" />}
      name="Talk with models"
      note="People write, they answer"
    />
  </Link>
);

function Beginning({
  canAdd,
  isTaking,
  take,
}: {
  canAdd: boolean;
  isTaking: boolean;
  take: (files: FoundFile[]) => void;
}) {
  const isTouch = useMedia("(pointer: coarse)");
  if (!canAdd)
    return (
      <Empty title="There is no data to label yet">
        Ask somebody who manages data in this organization to add some.
      </Empty>
    );
  return (
    <div className="flex min-h-80 flex-col items-center justify-center gap-5 rounded-lg border-2 border-line-2 border-dashed p-6 text-center">
      {isTaking ? (
        <p className="flex items-center gap-2.5 text-reading">
          <Spinner className="text-accent" /> Looking at the files
        </p>
      ) : (
        <>
          <p className="max-w-[34ch] text-reading text-ink-2">
            {isTouch
              ? "Images, videos, recordings, texts, Word files, tables, PDFs or point clouds. They become your first dataset."
              : "Drop images, videos, recordings, texts, Word files, tables, PDFs or point clouds here. They become your first dataset."}
          </p>
          <FileButtons
            onFiles={take}
            className="flex flex-wrap justify-center gap-2 max-sm:w-full max-sm:flex-col"
          />
          <ButtonLink to="/datasets?new=1" variant="ghost" size="sm">
            From a bucket or somewhere else
          </ButtonLink>
          <ButtonLink
            to="/projects/new?talk=talk-compare"
            variant="ghost"
            size="sm"
            icon={MessagesSquare}
          >
            No data: let people talk with models
          </ButtonLink>
        </>
      )}
    </div>
  );
}
