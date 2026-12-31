/** One answer for all tasks that somebody chose: a first one, or in place of a wrong one. */
import { Tags } from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
import { api, http, type Schemas } from "@/api/client";
import { ValueField } from "@/editor/panels/fields";
import { useProject } from "@/shell/project";
import { Button, Popover, toast, toastError } from "@/ui";
import type { TasksChosen } from "../projects/tasks/data";
import { mapChanged } from "./data";
import { effectInWords, labeledInWords, toLabelInWords } from "./labeled";

type Question = Schemas["Question"];
export type Answers = Schemas["AnswerIn"][];

/** Questions that the same answer can be given to for many items at once. */
const EASY: Question["type"][] = ["select", "multiselect", "boolean", "rating", "number"];

export const questionsForAreas = (schema: Schemas["LabelSchema"]): Question[] =>
  (schema.questions ?? []).filter(
    (q) => EASY.includes(q.type) && (q.scope ?? "item") === "item" && !q.show_if,
  );

/** What an answer would do to the chosen tasks. The server says it, so nothing is refused later. */
export function useEffectOf(chosen: TasksChosen, answers: Answers, finish: boolean) {
  const project = useProject();
  return api.useQuery(
    "post",
    "/projects/{project_id}/areas/count",
    { params: { path: { project_id: project.id } }, body: { ...chosen, answers, finish } },
    { enabled: answers.length > 0, placeholderData: (before) => before },
  );
}

/** Gives the answers, and says what happened, with the way to take it back. */
export function useAnswerAll(name: string, onDone: () => void, renew?: () => void) {
  const project = useProject();
  const path = { params: { path: { project_id: project.id } } };
  const undo = async ({ job, began_at }: Schemas["AreaLabeled"]) => {
    try {
      // First, so that nothing is labeled after the others are taken back.
      if (job) await http.POST("/jobs/{job_id}/cancel", { params: { path: { job_id: job.id } } });
      await http.POST("/projects/{project_id}/areas/undo", { ...path, body: { since: began_at } });
      renew?.();
      await mapChanged();
    } catch (error) {
      toastError(error);
    }
  };
  const { mutate, isPending } = api.useMutation("post", "/projects/{project_id}/areas/label", {
    onSuccess: (result, { body }) => {
      const what = labeledInWords(result, name, project.modality, { finished: !!body.finish });
      // Answers that are only filled in are replaced by doing it again.
      const back = { label: "Undo", run: () => void undo(result) };
      toast(what, body.finish ? back : undefined);
      onDone();
      renew?.();
      void mapChanged();
    },
    onError: toastError,
  });
  return { isPending, give: (body: Schemas["LabelIn"]) => mutate({ ...path, body }) };
}

export function OneAnswer({
  chosen,
  first,
  otherwise,
  onDone,
  renew,
}: {
  chosen: TasksChosen;
  /** Above the first question: answers that are likely. */
  first?: (choose: (value: unknown) => void) => ReactNode;
  /** What else can be done with the answers, below the button. */
  otherwise?: (answers: Answers, name: string) => ReactNode;
  onDone: () => void;
  /** Reads again what a map knows about its items. */
  renew?: () => void;
}) {
  const project = useProject();
  const questions = useMemo(() => questionsForAreas(project.label_schema), [project.label_schema]);
  const [values, setValues] = useState<Record<string, unknown>>({});
  const answers = Object.entries(values)
    .filter(([, value]) => value !== null && value !== "" && !isEmptyList(value))
    .map(([question_id, value]) => ({ question_id, value }));
  const name = nameOf(questions, values);
  const { data: found, error } = useEffectOf(chosen, answers, true);
  const effect = answers.length ? found : undefined;
  const { give, isPending } = useAnswerAll(name, onDone, renew);
  const changes = effect ? effect.first + effect.corrected : 0;
  return (
    <div className="space-y-5">
      {questions.map((q, i) => {
        const choose = (value: unknown) => setValues({ ...values, [q.id]: value });
        return (
          <fieldset key={q.id}>
            <legend className="mb-2 font-[600] text-small">{q.title}</legend>
            {i === 0 && !(q.id in values) && first?.(choose)}
            <ValueField
              field={q}
              aria-label={q.title}
              value={values[q.id] ?? null}
              onChange={choose}
            />
          </fieldset>
        );
      })}
      {/* In sight below a long list of answers, too. */}
      <div className="-mb-4 -bottom-4 sticky space-y-2 bg-raised pt-1 pb-4">
        <p className="num text-pretty text-ink-2 text-small empty:hidden" aria-live="polite">
          {error ? error.message : effect && effectInWords(effect, project.modality)}
        </p>
        <Button
          variant="primary"
          className="w-full"
          loading={isPending}
          disabled={!changes}
          onClick={() => give({ ...chosen, answers, finish: true })}
        >
          {!effect
            ? "Choose an answer"
            : changes
              ? toLabelInWords(effect, name, project.modality)
              : "Nothing to change"}
        </Button>
        {answers.length > 0 && otherwise?.(answers, name)}
      </div>
    </div>
  );
}

/** The same for selected photos and rows, from the bar below them. */
export function AnswerButton({
  chosen,
  onDone,
  renew,
}: {
  chosen: TasksChosen;
  onDone: () => void;
  renew?: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Popover
      side="top"
      open={open}
      onOpenChange={setOpen}
      className="w-80"
      trigger={
        <Button size="sm" icon={Tags}>
          Give one answer
        </Button>
      }
    >
      <OneAnswer
        chosen={chosen}
        renew={renew}
        onDone={() => {
          setOpen(false);
          onDone();
        }}
      />
    </Popover>
  );
}

const isEmptyList = (value: unknown) => Array.isArray(value) && !value.length;

function nameOf(questions: Question[], answers: Record<string, unknown>): string {
  return questions
    .flatMap((q) => {
      const value = answers[q.id];
      if (value == null || value === "" || isEmptyList(value)) return [];
      if (typeof value === "boolean")
        return `${q.title.replace(/\?$/, "")}: ${value ? "yes" : "no"}`;
      const name = (id: unknown) => q.options?.find((o) => o.id === id)?.name ?? String(id);
      return Array.isArray(value) ? value.map(name).join(", ") : name(value);
    })
    .join(", ");
}
