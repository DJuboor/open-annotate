/**
 * What somebody decided about tasks since they came: with labels, by settling where others differ,
 * or with one answer for many. The recorded lists change, so filters find it, and all of it can be
 * taken back.
 */
import type { Schemas } from "@/api/client";
import { MemoryServer } from "@/editor/memory";
import type { Stage, Workspace } from "@/editor/types";
import { answerTo, projectOf } from "./recording";
import { on, Refused } from "./server";

type State = Schemas["TaskState"];
type Said = Schemas["Said"];
type LabelSet = Schemas["LabelSet"];
type Annotation = Schemas["AnnotationOut"];

interface Decision {
  project: string;
  stage: Stage;
  state: State;
  /** Together with others that were decided at once. */
  at: string;
  /** Without it, the labels are as they were. */
  annotations?: Annotation[];
  comment?: string;
  /** Whose labels went back to them, by their assignments. */
  returned?: string[];
}
type Decided = Decision & { set: LabelSet; undo: () => void; before?: Decided };

/** The last decision about each task. Those before it hang on it, as a review does on labels. */
const decided = new Map<string, Decided>();
const allOf = (one: Decided | undefined): Decided[] => (one ? [...allOf(one.before), one] : []);
/** The tasks that somebody opened, with their labels. */
export const opened = new MemoryServer();

export const isDecided = (task: string): boolean => decided.has(task);
export const changedIn = (project: string): boolean =>
  [...decided.values()].some((d) => d.project === project);

export async function whoIsHere(): Promise<Schemas["UserRef"]> {
  const { id, name, email } = (await answerTo("/me")) as Schemas["Me"];
  return { id, name, email, has_account: true };
}

export const schemaOf = async (project: string): Promise<Schemas["LabelSchema"]> =>
  ((await answerTo(`/projects/${project}`)) as Schemas["ProjectDetail"]).label_schema;

/** A task as anybody finds it now. */
export async function lookAt(task: string): Promise<Workspace> {
  const look = (await answerTo(`/tasks/${task}`)) as Workspace | undefined;
  if (!look) throw new Refused(404, "not_found", "This task does not exist");
  const now = decided.get(task);
  if (!now) return look;
  const isBack = now.state === "todo";
  return {
    ...look,
    task: { ...look.task, state: now.state },
    annotations: isBack ? look.annotations : now.set.annotations,
    others: setsOf(task, look.others),
    shown: isBack ? look.shown : now.state === "done" ? null : now.set.assignment_id,
    returned_because: isBack ? now.comment! : look.returned_because,
    can_change: !isBack,
  };
}

/** Whose labels there are by now, with those from here. What was sent back has none of its own. */
function setsOf(task: string, sets: LabelSet[]): LabelSet[] {
  const all = allOf(decided.get(task));
  if (!all.length) return sets;
  const { returned = [] } = all.at(-1)!;
  const others = sets.map((s) => ({
    ...{ ...s, is_final: false },
    state: returned.includes(s.assignment_id) ? ("returned" as const) : s.state,
  }));
  return [...others, ...all.filter((d) => d.state !== "todo").map((d) => d.set)];
}

/** What labels say in a few words, as lists and cards show it. */
async function inWords(project: string, labels: Annotation[]): Promise<Said[]> {
  const { classes = [], questions = [] } = await schemaOf(project);
  const once = { count: 1, people: [], is_final: true };
  const marked = new Map<string, number>();
  const said: Said[] = [];
  for (const { kind, class_id, data } of labels) {
    if (kind !== "answer") {
      marked.set(class_id, (marked.get(class_id) ?? 0) + 1);
      continue;
    }
    const { value, target = null } = data as Schemas["Answer"];
    const options = questions.find((q) => q.id === class_id)?.options ?? [];
    const chosen = [value].flat().map((one) => options.find((o) => o.id === one));
    const words = typeof value === "boolean" ? (value ? "Yes" : "No") : String(value);
    const text = chosen.every(Boolean) ? chosen.map((o) => o!.name).join(", ") : words;
    said.push({
      ...once,
      question_id: class_id,
      target,
      value,
      text,
      color: chosen[0]?.color ?? null,
    });
  }
  for (const [value, n] of marked) {
    const { name = value, color = null } = classes.find((c) => c.id === value) ?? {};
    const text = n > 1 ? `${n} × ${name}` : name;
    said.push({ ...once, question_id: null, target: null, value, text, color });
  }
  return said;
}

const keyOf = ({ question_id, target, value }: Said) =>
  JSON.stringify([question_id, target, value]);

/** Changes a task, wherever it is shown. */
export async function decide(task: string, decision: Decision): Promise<void> {
  if (decided.get(task)?.stage === decision.stage) undo(task);
  const { project, stage, state, at, annotations } = decision;
  const [look, by, { rows, cards, classes }] = await Promise.all([
    lookAt(task),
    whoIsHere(),
    projectOf(project),
  ]);
  const i = rows.findIndex((row) => row.id === task);
  const [row, card] = [rows[i]!, cards[i]!.task];
  const before = { row: { ...row }, card: { ...card }, classes: classes[task]! };
  const labels = annotations ?? look.annotations;
  const isDone = state === "done";
  if (isDone || annotations) {
    const now = new Map((await inWords(project, labels)).map((s) => [keyOf(s), s]));
    const others = card.said.filter((s) => !now.has(keyOf(s)));
    card.said = [...now].map(([key, said]) => {
      const { people, count } = card.said.find((s) => keyOf(s) === key) ?? { people: [], count: 0 };
      if (people.some((p) => p.id === by.id)) return { ...said, people, count };
      return { ...said, people: [...people, by], count: count + 1 };
    });
    card.said.push(...others.map((s) => ({ ...s, is_final: false })));
    classes[task] = [...new Set(labels.map((l) => l.class_id))];
  }
  Object.assign(card, { state, disputed: false, needs_decision: false });
  Object.assign(row, {
    state,
    returns: row.returns + Number(state === "todo"),
    annotation_count: labels.length,
    people: [...row.people, { user: by, stage, state: "submitted" }],
    skip_reason: (state === "skipped" && decision.comment) || null,
    updated_at: at,
    completed_at: isDone ? at : null,
  });
  const set: LabelSet = {
    ...{ assignment_id: crypto.randomUUID(), user: by, origin: null, stage, state: "submitted" },
    ...{ is_final: isDone, submitted_at: at, active_ms: 0, annotations: labels },
  };
  const undoIt = () => {
    Object.assign(row, before.row);
    Object.assign(card, before.card);
    classes[task] = before.classes;
  };
  decided.set(task, { ...decision, set, undo: undoIt, before: decided.get(task) });
}

export function undo(task: string): void {
  const now = decided.get(task);
  now?.undo();
  if (now?.before) decided.set(task, now.before);
  else decided.delete(task);
}

/** Takes back what was decided at once. */
export function undoAllOf(at: string): number {
  const tasks = [...decided].filter(([, d]) => d.at === at).map(([task]) => task);
  for (const task of tasks) undo(task);
  return tasks.length;
}

on("get", "/tasks/{task_id}/labels", async ({ ids: [task] }) =>
  setsOf(task!, (await answerTo(`/tasks/${task}/labels`)) as LabelSet[]),
);

on("get", "/tasks/{task_id}/history", async ({ ids: [task] }) => {
  const events = (await answerTo(`/tasks/${task}/history`)) as Schemas["HistoryEvent"][];
  const since = allOf(decided.get(task!)).map(({ state, stage, comment = null, at, set }) => {
    const did = { todo: "return", skipped: "skip" }[state as string];
    const action = did ?? (stage === "review" ? "accept" : "submit");
    const { user, assignment_id: id } = set;
    const event = { id, action, round: 1, user, comment, active_ms: 0, created_at: at };
    return { ...event, annotations: null };
  });
  return [...events, ...since];
});
