/** Asks a connected model about a real item right away, before any project relies on it. */
import { useState } from "react";
import { api, type Schemas } from "@/api/client";
import { answersIn, isAsked } from "@/editor/required";
import type { Label } from "@/editor/types";
import { duration } from "@/lib/format";
import { summarize } from "@/pages/projects/tasks/words";
import { useOrg } from "@/shell/me";
import {
  Button,
  ClassName,
  Field,
  Input,
  messageOf,
  Notice,
  Segmented,
  Select,
  Skeleton,
  Spinner,
  Thumb,
} from "@/ui";

type Model = Schemas["ModelOut"];
type Task = Schemas["TaskRow"];
type Ask = "classify" | "detect" | "chat";

const ASKS: Record<Ask, string> = {
  classify: "Answer the questions",
  detect: "Mark things",
  chat: "Ask anything",
};
const SHOWN = 6;

/** What can be asked about data of this kind without somebody pointing at something. */
function asksFor(model: Pick<Model, "capabilities">, modality: Schemas["Modality"]): Ask[] {
  return (Object.keys(ASKS) as Ask[]).filter((ask) =>
    model.capabilities.some((c) => c.task === ask && c.modalities.includes(modality)),
  );
}

export function TryIt({ model }: { model: Model }) {
  const org = useOrg();
  const { data: projects = [] } = api.useQuery("get", "/orgs/{org_id}/projects", {
    params: { path: { org_id: org.id } },
  });
  const fitting = projects.filter((p) => p.covers.length && asksFor(model, p.modality).length);
  const [chosen, setChosen] = useState<string | null>(null);
  const project = fitting.find((p) => p.id === chosen) ?? fitting[0];
  if (!project) return null;
  return (
    <section className="mt-9">
      <h3 className="font-[620] text-heading">Try it</h3>
      <p className="mt-0.5 mb-4 text-ink-2 text-small">
        On an item of yours. Nothing is saved, and nobody else sees it.
      </p>
      <Field label="Items from">
        <Select
          value={project.id}
          onChange={setChosen}
          options={fitting.map((p) => ({ value: p.id, label: p.name }))}
        />
      </Field>
      <OnProject key={project.id} model={model} project={project} />
    </section>
  );
}

function OnProject({ model, project }: { model: Model; project: Schemas["ProjectOut"] }) {
  const path = { params: { path: { project_id: project.id } } };
  const { data: detail } = api.useQuery("get", "/projects/{project_id}", path);
  const tasks = api.useQuery("post", "/projects/{project_id}/tasks/query", {
    ...path,
    body: { limit: SHOWN },
  });
  const schema = detail?.label_schema;
  const asks = asksFor(model, project.modality).filter(
    (ask) =>
      ask === "chat" ||
      (ask === "classify" ? !!schema?.questions?.length : !!schema?.classes?.length),
  );
  const [picked, setPicked] = useState<string | null>(null);
  const [wanted, setAsk] = useState<Ask | null>(null);
  const [words, setWords] = useState("");
  const predict = api.useMutation("post", "/tasks/{task_id}/predict");
  const items = tasks.data?.items ?? [];
  const task = items.find((t) => t.id === picked) ?? items[0];
  const ask = wanted && asks.includes(wanted) ? wanted : asks[0];
  const canAsk = !!task && !!ask && (ask !== "chat" || !!words.trim());

  if (!schema || !tasks.data) return <Skeleton className="mt-4 h-20 w-full" />;
  if (!task) return null;
  if (!ask) {
    return (
      <p className="mt-4 text-ink-2 text-small">
        It can do nothing that the schema of this project asks for. Choose another project.
      </p>
    );
  }
  const run = () => {
    if (!canAsk) return;
    predict.mutate({
      params: { path: { task_id: task.id } },
      body: {
        model_connection_id: model.id,
        task: ask,
        class_ids: [],
        prompt: { points: [], text: ask === "chat" ? words.trim() : null },
      },
    });
  };
  const forget = () => predict.reset();
  return (
    <div className="mt-4 space-y-4">
      <div role="radiogroup" aria-label="Item" className="grid grid-cols-6 gap-2 pb-1">
        {items.map((t) => (
          <button
            key={t.id}
            type="button"
            role="radio"
            aria-checked={t === task}
            aria-label={t.item_key}
            title={t.item_key}
            onClick={() => {
              setPicked(t.id);
              forget();
            }}
            className="rounded-[9px] outline-2 outline-transparent outline-offset-2 aria-checked:outline-accent"
          >
            <Thumb item={{ ...t, modality: project.modality }} className="aspect-square w-full" />
          </button>
        ))}
      </div>
      {asks.length > 1 && (
        <Segmented
          className="flex"
          aria-label="What to ask"
          value={ask}
          onChange={(to) => {
            setAsk(to);
            forget();
          }}
          options={asks.map((value) => ({ value, label: ASKS[value] }))}
        />
      )}
      {ask === "chat" && (
        <Input
          aria-label="Your question"
          value={words}
          placeholder="What is unusual here?"
          onChange={(e) => setWords(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter") return;
            e.preventDefault();
            run();
          }}
        />
      )}
      <Button variant="primary" disabled={!canAsk} loading={predict.isPending} onClick={run}>
        Ask {model.name}
      </Button>
      <div aria-live="polite">
        {predict.error && (
          <Notice tone="bad" title="It gave no answer">
            {messageOf(predict.error)}
          </Notice>
        )}
        {predict.isPending && (
          <p className="flex items-center gap-2 text-ink-3 text-small">
            <Spinner className="size-3.5" /> A model that has to load first can take a minute
          </p>
        )}
        {predict.data && (
          <Said
            task={task}
            said={predict.data}
            schema={schema}
            isAnswering={ask === "classify"}
            isPicture={project.modality === "image"}
          />
        )}
      </div>
    </div>
  );
}

function Said({
  task,
  said,
  schema,
  isAnswering,
  isPicture,
}: {
  task: Task;
  said: Schemas["Prediction"];
  schema: Schemas["LabelSchema"];
  isAnswering: boolean;
  isPicture: boolean;
}) {
  const { marks, answers } = summarize(said.annotations as Schemas["AnnotationOut"][], schema);
  const given = answersIn(new Map((said.annotations as Label[]).map((a) => [a.id, a])));
  const open = schema.questions?.filter(
    (q) =>
      isAnswering &&
      q.required &&
      (q.scope ?? "item") === "item" &&
      !given.has(q.id) &&
      isAsked(q, given),
  );
  const isNothing = !marks.length && !answers.length && !said.text;
  return (
    <div className="space-y-3">
      {isPicture && marks.length > 0 && <Marked task={task} said={said} schema={schema} />}
      {said.text && <p className="whitespace-pre-line text-pretty text-reading">{said.text}</p>}
      {(answers.length > 0 || !!open?.length) && (
        <dl className="space-y-2 text-body">
          {answers.map((a) => (
            <div key={a.id}>
              <dt className="text-ink-3 text-small">{a.title}</dt>
              <dd className="font-[580] [overflow-wrap:anywhere]">{a.text}</dd>
            </div>
          ))}
          {open?.map((q) => (
            <div key={q.id}>
              <dt className="text-ink-3 text-small">{q.title}</dt>
              <dd>No answer</dd>
            </div>
          ))}
        </dl>
      )}
      {marks.length > 0 && (
        <ul className="flex flex-wrap gap-x-4 gap-y-1.5 text-body">
          {marks.map((m) => (
            <li key={m.id} className="flex items-center gap-1.5">
              <ClassName name={m.name} color={m.color} />
              <span className="num text-ink-3">{m.count}</span>
            </li>
          ))}
        </ul>
      )}
      {isNothing && <p className="text-body">It found nothing here.</p>}
      <p className="num text-ink-3 text-small">Answered in {tookFor(said.latency_ms)}</p>
    </div>
  );
}

export const tookFor = (ms: number): string => (ms < 1000 ? `${ms} ms` : duration(ms));

/** The picture with the boxes and outlines the model drew. */
function Marked({
  task,
  said,
  schema,
}: {
  task: Task;
  said: Schemas["Prediction"];
  schema: Schemas["LabelSchema"];
}) {
  const { data: item } = api.useQuery("get", "/items/{item_id}", {
    params: { path: { item_id: task.item_id } },
  });
  if (!item?.width || !item.height || !task.thumb_url) return null;
  return (
    <div className="relative overflow-hidden rounded-md">
      <img src={task.thumb_url} alt={task.item_key} className="block w-full" />
      <svg
        aria-hidden="true"
        viewBox={`0 0 ${item.width} ${item.height}`}
        preserveAspectRatio="none"
        className="absolute inset-0 size-full"
      >
        {said.annotations.map((a) => {
          const color = schema.classes?.find((c) => c.id === a.class_id)?.color ?? "currentColor";
          const look = {
            fill: color,
            fillOpacity: 0.15,
            stroke: color,
            strokeWidth: 2,
            vectorEffect: "non-scaling-stroke" as const,
          };
          if (a.kind === "bbox" || a.kind === "table") {
            const b = a.data as Record<"x" | "y" | "w" | "h", number> & { r?: number };
            const turn = b.r ? `rotate(${b.r} ${b.x + b.w / 2} ${b.y + b.h / 2})` : undefined;
            return (
              <rect
                key={a.id}
                x={b.x}
                y={b.y}
                width={b.w}
                height={b.h}
                transform={turn}
                {...look}
              />
            );
          }
          if (a.kind !== "polygon") return null; // others are counted below
          const rings = (a.data as { rings: [number, number][][] }).rings;
          return (
            <path
              key={a.id}
              fillRule="evenodd"
              d={rings.map((ring) => `M${ring.join("L")}Z`).join("")}
              {...look}
            />
          );
        })}
      </svg>
    </div>
  );
}
