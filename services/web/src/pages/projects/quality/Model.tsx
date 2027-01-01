/** How good the suggestions of a model or an import are, measured against final labels. */
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { api, type Schemas } from "@/api/client";
import { useAddress } from "@/lib/address";
import { count, percent, plural } from "@/lib/format";
import { whenSame } from "@/lib/labels";
import { useCanInProject, useProject } from "@/shell/project";
import {
  ButtonLink,
  Combobox,
  Empty,
  LoadError,
  Section,
  Select,
  Strip,
  TextButton,
  ticksBetween,
} from "@/ui";
import { CellSheet, modelLink } from "./CellSheet";
import { ConfidenceChart } from "./ConfidenceChart";
import { bestBalance, type Curve, curveOf, firstWith, scoresAt } from "./confidence";
import { MixedUp, type Sides } from "./Mixed";
import { Classes } from "./ModelClasses";
import { isFor, MEASURES } from "./measures";
import { saidKey, type Use } from "./mixups";
import { SurenessChart } from "./SurenessChart";
import {
  Answer,
  Counted,
  NamedLink,
  NotCounted,
  PICTURES,
  PictureLink,
  Rows,
  whileCounting,
} from "./shared";
import { ENOUGH } from "./words";

type Evaluation = Schemas["Evaluation"];

export default function Model() {
  const project = useProject();
  const manage = useCanInProject("project.manage");
  const { one } = useAddress();
  const origins = api.useQuery("get", "/projects/{project_id}/evaluations", {
    params: { path: { project_id: project.id } },
  });
  if (origins.error) return <LoadError error={origins.error} retry={origins.refetch} />;
  if (!origins.data) return <Rows />;
  if (!origins.data.length)
    return (
      <Empty
        title="No suggestions to measure"
        action={
          manage && <ButtonLink to={`/projects/${project.id}/models`}>Go to models</ButtonLink>
        }
      >
        When a model or an import has suggested labels here, this page compares them with what
        people made final.
      </Empty>
    );
  // The one with the most tasks says the most.
  const largest = origins.data.toSorted((a, b) => b.task_count - a.task_count)[0]!;
  const origin = origins.data.find((o) => o.origin === one("origin")) ?? largest;
  return <Measured key={origin.origin} origin={origin.origin} origins={origins.data} />;
}

/** The confidence follows the pointer at once, and the address and the server when it rests. */
function useConfidence(): [number, number, (value: number) => void] {
  const { one, set } = useAddress();
  const given = Math.min(Math.max(Number(one("confidence")) || 0, 0), 1);
  const [value, setValue] = useState(given);
  // biome-ignore lint/correctness/useExhaustiveDependencies: only when somebody moved it
  useEffect(() => {
    if (value === given) return;
    const timer = setTimeout(() => set({ confidence: value ? value.toFixed(2) : null }), 250);
    return () => clearTimeout(timer);
  }, [value]);
  return [value, given, setValue];
}

const OVERLAPS = ["0.3", "0.5", "0.7", "0.75", "0.9"];
const EXACT = "1"; // for marked text, where papers ask for the same first and last character

function Measured({ origin, origins }: { origin: string; origins: Schemas["Origin"][] }) {
  const project = useProject();
  const { one, set } = useAddress();
  const isText = !!project.label_schema.classes?.some((c) => c.kinds.includes("span"));
  const overlaps = isText ? [...OVERLAPS, EXACT] : OVERLAPS;
  const iou = overlaps.includes(one("overlap") ?? "") ? one("overlap")! : "0.5";
  const [confidence, settled, setConfidence] = useConfidence();
  const { data, error, refetch } = api.useQuery(
    "get",
    "/projects/{project_id}/evaluation",
    {
      params: {
        path: { project_id: project.id },
        query: { origin, iou: Number(iou), min_confidence: settled },
      },
    },
    { ...whileCounting, placeholderData: (before) => before },
  );
  const hasClasses = !!project.label_schema.classes?.length;
  const controls = (
    <>
      <Combobox
        aria-label="Suggestions from"
        className="h-8.5 w-60 text-small pointer-coarse:h-10"
        value={origin}
        onChange={(next) => set({ origin: next, cell: null })}
        options={origins.map((o) => ({
          value: o.origin,
          text: o.origin,
          note: plural(o.task_count, "task"),
        }))}
      />
      {hasClasses && (
        <Select
          aria-label="Overlap that is needed"
          size="sm"
          className="w-60"
          value={iou}
          onChange={(overlap) => set({ overlap: overlap === "0.5" ? null : overlap })}
          options={overlaps.map((o) => ({
            value: o,
            label:
              o === EXACT
                ? "Found when exactly the same"
                : `Found when ${Math.round(Number(o) * 100)}% overlaps`,
          }))}
        />
      )}
    </>
  );
  if (error && !data) return <LoadError error={error} retry={refetch} />;
  if (!data) return <Rows />;
  if (data.computed_at && !data.task_count)
    return (
      <>
        <div className="flex flex-wrap gap-2.5">{controls}</div>
        <Empty title="No task is finished yet">
          {plural(origins.find((o) => o.origin === origin)!.task_count, "task")} have suggestions of{" "}
          {origin}. As soon as people finish some of them, this page shows how good they were.
        </Empty>
      </>
    );
  if (!data.computed_at)
    return (
      <>
        <div className="mb-7 flex flex-wrap gap-2.5">{controls}</div>
        <NotCounted of={data} />
      </>
    );
  return (
    <Results
      data={data}
      controls={controls}
      confidence={confidence}
      settled={settled}
      iou={Number(iou)}
      onConfidence={setConfidence}
    />
  );
}

/** What a model says against what people say: here one of the two is right. */
const MODEL: Sides = {
  between: "the model says",
  missed: "not found",
  extra: "Nothing",
  rows: "People",
  columns: "Model",
};

function Results({
  data,
  controls,
  confidence,
  settled,
  iou,
  onConfidence,
}: {
  data: Evaluation;
  controls: ReactNode;
  confidence: number;
  settled: number;
  iou: number;
  onConfidence: (value: number) => void;
}) {
  const project = useProject();
  const { one, set, openPanel } = useAddress();
  const chosen = data.classes.find((c) => c.class_id === one("class") && c.suggested_from);
  const ofClasses = useMemo(
    () => curveOf(chosen ? [chosen] : data.classes),
    [chosen, data.classes],
  );
  const ofAnswers = useMemo(() => curveOf(data.questions), [data.questions]);
  const curve = ofClasses ?? ofAnswers;
  const isAnswers = !ofClasses;
  // Relations have no confidence of their own.
  const outside = data.classes.filter((c) => !c.suggested_from).map((c) => c.name);
  const seen = data.seen_tasks ?? 0;
  const open = (cell: string) => openPanel({ cell });
  const several = data.questions.length > 1 || data.classes.length > 0;
  return (
    <>
      <Answer
        value={percent(curve ? scoresAt(curve, confidence).precision : data.accuracy)}
        actions={controls}
        below={
          <>
            <Counted of={data} />
            {whenSame(project.label_schema) && (
              <p className="mt-1.5 max-w-[60ch] text-pretty">{whenSame(project.label_schema)}</p>
            )}
            {seen > 0 && (
              <p className="mt-1.5 max-w-[60ch] text-pretty">
                In {count(seen)} of the {plural(data.total_tasks, "task")} people started from
                suggestions, which makes a model look better than it is.{" "}
                <NamedLink to={`/projects/${project.id}/settings`}>
                  Have some tasks labeled without them
                </NamedLink>{" "}
                to measure it fairly.
              </p>
            )}
          </>
        }
        chart={
          curve ? (
            <>
              <ConfidenceChart
                curve={curve}
                value={confidence}
                isAnswers={isAnswers}
                onChange={onConfidence}
              />
              <Proposals curve={curve} isAnswers={isAnswers} onUse={onConfidence} />
            </>
          ) : (
            <RightAbout uses={data.uses} onOpen={open} />
          )
        }
      >
        <Verdict
          data={data}
          curve={curve}
          isAnswers={isAnswers}
          confidence={confidence}
          name={chosen?.name}
        />
      </Answer>
      {data.mixups.length > 0 ? (
        <MixedUp
          title="Where it differs from people"
          mixups={data.mixups}
          uses={data.uses}
          sides={MODEL}
          onOpen={open}
          onUse={(key) => open(`${key}|${key.split("|")[1]}`)}
        />
      ) : (
        <Section title="Where it differs from people">
          <p className="text-body text-ink-2">
            Nowhere. It says the same as people{settled > 0 && " at this confidence"}.
          </p>
        </Section>
      )}
      {curve && (
        <Section>
          <SurenessChart curve={curve} />
        </Section>
      )}
      {data.classes.length > 0 && (
        <Section
          title="Classes"
          description={
            ofClasses
              ? `Choose one to see its curve above.${outside.length ? ` Not in the curve: ${outside.join(", ")}.` : ""}`
              : "These suggestions come without a confidence, so all of them count."
          }
          actions={
            chosen && (
              <TextButton className="text-small" onClick={() => set({ class: null })}>
                Show all classes in the curve
              </TextButton>
            )
          }
        >
          <Classes
            classes={data.classes}
            measures={data.measures ?? []}
            confidence={confidence}
            chosen={chosen?.class_id ?? null}
          />
        </Section>
      )}
      <Papers
        measures={(data.measures ?? []).filter((m) => m.class_id === (chosen?.class_id ?? null))}
        of={chosen?.name}
      />
      {data.questions.length > 0 && several && (
        <Section title="Answers">
          <ul className="divide-y divide-line">
            {data.questions.map((q) => (
              <li key={q.class_id} className="flex items-baseline gap-x-6 py-3">
                <div className="min-w-0 flex-1">
                  <p className="font-[560] text-body">{q.name}</p>
                  <p className="mt-0.5 text-ink-3 text-small">{inWords(q)}</p>
                </div>
                <span className="num text-heading">{percent(q.accuracy)}</span>
              </li>
            ))}
          </ul>
        </Section>
      )}
      {data.worst.length > 0 && (
        <Section
          title="Tasks where it was worst"
          description="Each opens with the final labels, and the suggestions on top."
        >
          <ul className={PICTURES}>
            {data.worst.map((t) => (
              <PictureLink key={t.id} task={t} to={modelLink(t, data.origin, settled)} />
            ))}
          </ul>
        </Section>
      )}
      <CellSheet origin={data.origin} iou={iou} confidence={settled} uses={data.uses} />
    </>
  );
}

/** The numbers that papers report about this kind of data. */
function Papers({ measures, of }: { measures: Schemas["ModelMeasure"][]; of?: string }) {
  const { modality } = useProject();
  const value = new Map(measures.map((m) => [m.name, m.value]));
  const known = Object.keys(MEASURES).filter((name) => value.has(name) && isFor(name, modality));
  // The errors say the same as these, and the overlap is for what has no measure of its own.
  const said = ["overlap", "words", "characters", ...(value.has("der") ? ["same_time"] : [])];
  const told = known.filter((name) => !said.includes(name));
  const shown = told.length ? told : known;
  if (!shown.length) return null;
  return (
    <Section
      title={`As papers report it${of ? `: ${of}` : ""}`}
      description="The model and the people who made the labels final, compared in the same way as two people."
    >
      <ul className="divide-y divide-line">
        {shown.map((name) => {
          const { title, says, paper } = MEASURES[name]!;
          return (
            <li key={name} className="flex items-baseline gap-x-6 py-3">
              <div className="min-w-0 flex-1">
                <p className="font-[560] text-body">{title}</p>
                <p className="mt-0.5 max-w-[65ch] text-ink-3 text-small">
                  {says(value.get(name)!)}
                </p>
              </div>
              <div className="shrink-0 text-right">
                <p className="num text-heading">{percent(value.get(name), 1)}</p>
                <p className="mt-0.5 text-ink-3 text-small">{paper}</p>
              </div>
            </li>
          );
        })}
      </ul>
    </Section>
  );
}

/** For a model that does not say how sure it is: what it can be trusted with. */
function RightAbout({ uses, onOpen }: { uses: Use[]; onOpen: (cell: string) => void }) {
  const known = uses.filter((u) => u.a > 0);
  const points = known
    .map((u) => ({
      id: saidKey(u),
      name: u.name,
      value: u.both / u.a,
      color: u.color,
      isFaint: u.a < ENOUGH,
      note: `${count(u.both)} of ${count(u.a)}`,
    }))
    .sort((a, b) => a.value - b.value);
  if (points.length < 3 || points[0]!.value === 1) return null;
  const domain: [number, number] = [Math.max(0, Math.floor(points[0]!.value * 20 - 0.5) / 20), 1];
  return (
    <figure>
      <figcaption>
        <h2 className="font-[600] text-body">How often it says the same as people about each</h2>
      </figcaption>
      <Strip
        className="mt-1"
        label="Answers and classes by how often the model is right"
        points={points}
        domain={domain}
        ticks={ticksBetween(domain, 4)}
        format={(v) => percent(v)}
        onSelect={(key) => onOpen(`${key}|${key.split("|")[1]}`)}
      />
    </figure>
  );
}

function inWords(q: Schemas["QuestionScore"]): string {
  if (!q.answered) return `The model answered none of ${plural(q.support, "question")}`;
  const missing = q.support - q.answered;
  return [
    `Of ${plural(q.answered, "answer")}`,
    q.kappa != null && `${q.kappa.toFixed(2)} beyond chance`,
    missing > 0 && `no answer to ${count(missing)} more`,
  ]
    .filter(Boolean)
    .join(", ");
}

function Verdict({
  data,
  curve,
  isAnswers,
  confidence,
  name,
}: {
  data: Evaluation;
  curve: Curve | null;
  isAnswers: boolean;
  confidence: number;
  name: string | undefined;
}) {
  const on = `on ${plural(data.total_tasks, "finished task")}`;
  const least = confidence > 0 && ` with a confidence of ${confidence.toFixed(2)} or more`;
  if (!curve)
    return data.accuracy == null ? (
      <p>
        The suggestions of {data.origin} are compared with final labels below, {on}.
      </p>
    ) : (
      <p>
        of the answers of {data.origin} are right, {on}.
      </p>
    );
  const { recall } = scoresAt(curve, confidence);
  if (isAnswers)
    return (
      <p>
        of its answers{least} are right, {on}. That is the right answer to{" "}
        <strong className="num font-[620]">{percent(recall)}</strong> of all questions.
      </p>
    );
  return (
    <p>
      of what it suggests{name && ` as ${name}`}
      {least} is right, {on}. It finds <strong className="num font-[620]">{percent(recall)}</strong>{" "}
      of {name ? `every ${name}` : "what people labeled"}.
      {data.accuracy != null && <> Of its answers, {percent(data.accuracy)} are right.</>}
    </p>
  );
}

const GOAL = 0.95;

/** Two confidences that people usually look for. */
function Proposals({
  curve,
  isAnswers,
  onUse,
}: {
  curve: Curve;
  isAnswers: boolean;
  onUse: (value: number) => void;
}) {
  const balance = bestBalance(curve);
  const sure = firstWith(curve, GOAL);
  const said = (at: number) => {
    const { precision, recall } = scoresAt(curve, at);
    return `${percent(precision)} right, ${percent(recall)} ${isAnswers ? "of all questions" : "found"}`;
  };
  return (
    <ul className="mt-4 space-y-1.5 text-ink-2 text-small">
      <li>
        Best balance (F1):{" "}
        <TextButton onClick={() => onUse(balance)}>from {balance.toFixed(2)}</TextButton>,{" "}
        {said(balance)}
      </li>
      <li>
        {sure === null ? (
          `Never ${percent(GOAL)} right, whatever the confidence`
        ) : (
          <>
            At least {percent(GOAL)} right:{" "}
            <TextButton onClick={() => onUse(sure)}>from {sure.toFixed(2)}</TextButton>,{" "}
            {said(sure)}
          </>
        )}
      </li>
    </ul>
  );
}
