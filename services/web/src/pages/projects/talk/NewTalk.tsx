/**
 * Starting a project in which people talk with models: what they do, what they talk about, who
 * answers, and who takes part.
 */
import { useState } from "react";
import { useNavigate } from "react-router";
import { ApiError, api, refresh, type Schemas } from "@/api/client";
import { useAddress } from "@/lib/address";
import { cn } from "@/lib/cn";
import { count, plural } from "@/lib/format";
import { NewFromTable } from "@/pages/datasets/add/FromTable";
import type { Tables } from "@/pages/datasets/add/intake";
import { useIntake } from "@/pages/datasets/add/useIntake";
import { SchemaPicture } from "@/pages/schemas/SchemaPicture";
import { useCan, useOrg } from "@/shell/me";
import {
  Button,
  Field,
  Input,
  LoadError,
  Notice,
  Segmented,
  Skeleton,
  Tabs,
  Textarea,
  TextButton,
  Waiting,
} from "@/ui";
import { PictureChoices, PictureTile, StepPage } from "../../steps";
import {
  AddTile,
  type Chosen,
  ChosenPart,
  DatasetTiles,
  selectionOf,
  useChosenCount,
  useUsable,
} from "../DataPicker";
import { TalkPreview } from "../new/Preview";
import { WorkQuestion } from "../new/WorkQuestion";
import { Amount } from "../parts";
import { taking, useCandidates } from "../people";
import { freeName, NEW_WORKFLOW } from "../workflow";
import { exampleFor } from "./example";
import { Speakers } from "./Speakers";
import { type About, lacking, MOST_TOPICS, type Rules, topicsOf } from "./talks";

type Template = Schemas["SchemaTemplate"];
const STEPS = ["Task", "Topics", "Models", "People"];
const QUESTIONS = [
  "What should people do?",
  "What do they talk about?",
  "Who answers them?",
  "Who does it, and how?",
];
const BACK = { to: "/projects", label: "Projects" };

export function NewTalk() {
  const { data, error, refetch } = api.useQuery(
    "get",
    "/schema-templates",
    {},
    { staleTime: Number.POSITIVE_INFINITY },
  );
  const templates = data?.filter((t) => t.talk);
  if (error && !data)
    return (
      <StepPage title="New project" back={BACK} question={QUESTIONS[0]!}>
        <LoadError error={error} retry={refetch} />
      </StepPage>
    );
  if (!templates)
    return (
      <StepPage title="New project" back={BACK} question={QUESTIONS[0]!}>
        <Waiting>
          <Skeleton className="h-48 w-full rounded-md" />
        </Waiting>
      </StepPage>
    );
  return <Form templates={templates} />;
}

function Form({ templates }: { templates: Template[] }) {
  const org = useOrg();
  const go = useNavigate();
  const { one, set } = useAddress();
  const template = templates.find((t) => t.id === one("talk")) ?? templates[0]!;
  const [changed, setRules] = useState<Partial<Rules>>({});
  const rules: Rules = { ...template.talk, ...changed };
  const [about, setAbout] = useState<About>({ kind: "topics", text: "", each: 1 });
  const [data, setData] = useState<Chosen | null>(null);
  const [fromData, setFromData] = useState(!!one("dataset"));
  const [table, setTable] = useState<Tables | null>(null);
  const usable = useUsable("chat");
  const [review, setReview] = useState(NEW_WORKFLOW.review_percent);
  const [people, setPeople] = useState<string[]>([]);
  const [typedName, setTypedName] = useState<string | null>(null);
  const everybody = useCandidates();
  const { data: projects } = api.useQuery("get", "/orgs/{org_id}/projects", {
    params: { path: { org_id: org.id } },
  });

  const all = (datasetId: string): Chosen => ({
    datasetId,
    modality: "chat",
    filter: {},
    sample: null,
  });
  const sent = one("dataset");
  const chosen = fromData ? (data ?? (sent ? all(sent) : null)) : null;
  const { taken } = useChosenCount(chosen);
  const topics = fromData ? [] : topicsOf(about);
  const conversations = fromData ? (taken ?? 0) : topics.length;
  const create = api.useMutation("post", "/orgs/{org_id}/projects", {
    onSuccess: (project) => {
      void refresh(
        "/orgs/{org_id}/projects",
        "/orgs/{org_id}/ontologies",
        "/orgs/{org_id}/datasets",
        "/orgs/{org_id}/invitations",
        "/me/work",
      );
      go(`/projects/${project.id}`);
    },
  });
  const failed = create.error instanceof ApiError ? create.error : null;

  const name = typedName ?? freeName("Conversations", projects?.map((p) => p.name) ?? []);
  const noTopics = !conversations
    ? fromData
      ? "Choose a dataset"
      : "Write a topic, or let people talk freely"
    : topics.length > MOST_TOPICS
      ? `${count(topics.length)} conversations are too many to paste. Up to ${count(MOST_TOPICS)} work, and more as a table`
      : null;
  const missing = [null, noTopics, lacking(rules), name.trim() ? null : "Give the project a name"];
  const at = Math.min(Math.max(Number(one("step") ?? 1) - 1, 0), STEPS.length - 1);
  const onStep = (step: number) => set({ step: step ? String(step + 1) : null }, { push: true });
  const isLast = at === STEPS.length - 1;
  const lacks = missing.slice(0, at + 1).find(Boolean);
  const reviews = Math.round((conversations * review) / 100);

  const submit = () =>
    create.mutate({
      params: { path: { org_id: org.id } },
      body: {
        name: name.trim(),
        modality: "chat",
        label_schema: template.label_schema,
        instructions: template.instructions,
        workflow: { ...NEW_WORKFLOW, review_percent: review, talk: rules },
        ...taking(everybody.people, people),
        ...(chosen ? { dataset_id: chosen.datasetId, items: selectionOf(chosen) } : { topics }),
      },
    });

  return (
    <StepPage
      title="New project"
      back={BACK}
      steps={STEPS}
      at={at}
      onStep={onStep}
      question={QUESTIONS[at]!}
      description={at === 0 && template.description}
      preview={
        !table && (
          <TalkPreview
            schema={template.label_schema}
            rules={rules}
            {...exampleFor(template.id, rules)}
          />
        )
      }
      note={
        lacks ? (
          <p className="text-body">{lacks}.</p>
        ) : at > 0 && conversations > 0 ? (
          <p className="num text-body">
            {plural(conversations, "conversation")}
            {isLast &&
              reviews > 0 &&
              ` and ${review < 100 ? "about " : ""}${plural(reviews, "review")}`}
            .
          </p>
        ) : null
      }
      buttons={
        !table && (
          <>
            {at > 0 && (
              <Button size="lg" variant="ghost" onClick={() => onStep(at - 1)}>
                Back
              </Button>
            )}
            <Button
              size="lg"
              variant="primary"
              disabled={!!lacks}
              loading={create.isPending}
              onClick={isLast ? submit : () => onStep(at + 1)}
            >
              {isLast ? "Create project" : "Continue"}
            </Button>
          </>
        )
      }
    >
      {at === 0 && (
        <PictureChoices label="Tasks" className="grid grid-cols-2 gap-x-4 gap-y-6 sm:grid-cols-3">
          {templates.map((t) => (
            <PictureTile
              key={t.id}
              name={t.name}
              on={t === template}
              onPick={() => {
                setRules({ models: rules.models });
                set({ talk: t.id });
              }}
            >
              <SchemaPicture modality="chat" schema={t.label_schema} className="rounded-md" />
            </PictureTile>
          ))}
        </PictureChoices>
      )}
      {at === 1 && (
        <Topics
          {...{ about, setAbout, template, fromData, setFromData, table, setTable, usable }}
          chosen={chosen}
          onPick={(id) => setData(all(id))}
          onPart={setData}
        />
      )}
      {at === 2 && (
        <>
          <Speakers
            speakers={rules.models ?? []}
            onChange={(models) => setRules({ ...changed, models })}
            wanted={rules.answers ?? 2}
          />
          {(rules.answers ?? 2) > 1 && (rules.models?.length ?? 0) > 2 && (
            <div className="mt-7">
              <h2 className="mb-2 font-[620] text-body">How many answer each message?</h2>
              <Segmented
                aria-label="How many answer each message"
                value={String(rules.answers)}
                onChange={(n) => setRules({ ...changed, answers: Number(n) })}
                options={["2", "3", "4"]
                  .slice(0, (rules.models?.length ?? 0) - 1)
                  .map((n) => ({ value: n, label: n }))}
              />
              {rules.models!.length > rules.answers! && (
                <p className="mt-2 max-w-[56ch] text-ink-2 text-small">
                  Each conversation draws {rules.answers} of the {rules.models!.length} and keeps
                  them to its end.
                </p>
              )}
            </div>
          )}
        </>
      )}
      {isLast && (
        <>
          <Field
            label="Name of the project"
            hint="People who talk see it, so do not name the models"
            error={failed?.field("name")}
            className="mb-9 max-w-md"
          >
            <Input value={name} onChange={(e) => setTypedName(e.target.value)} maxLength={200} />
          </Field>
          <WorkQuestion
            one="conversation"
            talk={rules}
            onTalk={(next) => setRules({ ...changed, ...next })}
            workflow={{ ...NEW_WORKFLOW, review_percent: review }}
            onChange={(next) => setReview(next.review_percent)}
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

/** Topics that somebody writes, those of a dataset, or none. */
function Topics({
  about,
  setAbout,
  template,
  fromData,
  setFromData,
  table,
  setTable,
  usable: { datasets, arrivalOf },
  chosen,
  onPick,
  onPart,
}: {
  about: About;
  setAbout: (about: About) => void;
  template: Template;
  fromData: boolean;
  setFromData: (on: boolean) => void;
  table: Tables | null;
  setTable: (tables: Tables | null) => void;
  usable: ReturnType<typeof useUsable>;
  chosen: Chosen | null;
  onPick: (datasetId: string) => void;
  onPart: (chosen: Chosen) => void;
}) {
  const canAdd = useCan("data.write");
  const [kept, setKept] = useState(about.kind === "topics" ? about : null);
  const { take, isTaking, problem } = useIntake(onPick, setTable);
  if (table)
    return (
      <NewFromTable
        key={table.files[0]!.path}
        tables={table}
        onDataset={(id) => {
          setTable(null);
          onPick(id);
        }}
        onCancel={() => setTable(null)}
      />
    );
  const dataset = datasets?.find((d) => d.id === chosen?.datasetId);
  const write = (next: Extract<About, { kind: "topics" }>) => {
    setKept(next);
    setAbout(next);
  };
  const topics = about.kind === "topics" ? about : null;
  return (
    <Tabs
      value={fromData ? "data" : about.kind}
      onChange={(kind) => {
        setFromData(kind === "data");
        if (kind === "topics") setAbout(kept ?? { kind, text: "", each: 1 });
        if (kind === "free") setAbout({ kind, many: 20 });
      }}
      tabs={[
        {
          value: "topics",
          label: "Topics",
          content: topics && (
            <>
              <Field
                label="One topic on each line"
                hint="Each becomes a conversation. Say what the person wants, not what to write."
              >
                <Textarea
                  rows={9}
                  className="text-reading leading-7"
                  value={topics.text}
                  placeholder={template.topics?.slice(0, 2).join("\n")}
                  onChange={(e) => write({ ...topics, text: e.target.value })}
                />
              </Field>
              <div className="mt-3 flex flex-wrap items-center gap-x-6 gap-y-3 text-body">
                {!topics.text.trim() && (
                  <TextButton
                    onClick={() => write({ ...topics, text: template.topics!.join("\n") })}
                  >
                    Start with {count(template.topics!.length)} examples
                  </TextButton>
                )}
                {topics.text.trim() && (
                  <span className="flex items-center gap-3">
                    Conversations about each topic
                    <Amount
                      live
                      aria-label="Conversations about each topic"
                      min={1}
                      max={100}
                      value={topics.each}
                      onChange={(each) => write({ ...topics, each })}
                    />
                  </span>
                )}
              </div>
            </>
          ),
        },
        {
          value: "data",
          label: "A dataset or table",
          content: (
            <>
              <p className="mb-5 max-w-[60ch] text-pretty text-body text-ink-2">
                A table with a column “topic”, or chats that have begun already. Where a person had
                the last word, the models answer that first.
              </p>
              {problem && (
                <Notice tone="bad" title="Nothing here can be talked about" className="mb-6">
                  {problem}
                </Notice>
              )}
              {datasets ? (
                <DatasetTiles
                  datasets={datasets}
                  arrivalOf={arrivalOf}
                  chosen={chosen?.datasetId}
                  onPick={(d) => onPick(d.id)}
                  onlyKind="chat"
                  lead={canAdd && <AddTile take={take} isTaking={isTaking} />}
                />
              ) : (
                <Skeleton className="h-40 w-full rounded-md" />
              )}
              {chosen && dataset && (
                <div className="mt-6">
                  <ChosenPart chosen={chosen} dataset={dataset} onChange={onPart} />
                </div>
              )}
            </>
          ),
        },
        {
          value: "free",
          label: "Whatever they like",
          content: about.kind === "free" && (
            <div className={cn("flex flex-wrap items-center gap-3 text-body")}>
              How many conversations?
              <Amount
                live
                aria-label="How many conversations"
                min={1}
                max={MOST_TOPICS}
                value={about.many}
                onChange={(many) => setAbout({ kind: "free", many })}
              />
            </div>
          ),
        },
      ]}
    />
  );
}
