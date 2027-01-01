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
  /** What was said in a conversation that somebody held. */
  turns?: Workspace["turns"];
  comment?: string;
  /** Whose labels go back to them, by their assignments. Without it, everybody's. */
  returned?: string[];
  /** What the history calls it, for decisions about many tasks that nobody opened. */
  action?: string;
}
interface Decided extends Decision {
  by: Schemas["UserRef"];
  /** Everybody's labels since then, and which of them somebody sees. */
  sets: LabelSet[];
  labels: Annotation[];
  shown: string | null;
  wasDisputed: boolean;
  undo: () => void;
  before?: Decided;
}

/** The last decision about each task. Those before it hang on it, as a review does on labels. */
const decided = new Map<string, Decided>();
const allOf = (one: Decided | undefined): Decided[] => (one ? [...allOf(one.before), one] : []);
/** The tasks that somebody opened, with their labels. */
export const opened = new MemoryServer();

export const isDecided = (task: string): boolean => decided.has(task);
export const decisionOn = (task: string) => decided.get(task);
export const changedIn = (project: string): boolean =>
  [...decided.values()].some((d) => d.project === project);

export async function whoIsHere(): Promise<Schemas["UserRef"]> {
  const { id, name, email } = (await answerTo("/me")) as Schemas["Me"];
  return { id, name, email, has_account: true };
}

export const schemaOf = async (project: string): Promise<Schemas["LabelSchema"]> =>
  ((await answerTo(`/projects/${project}`)) as Schemas["ProjectDetail"]).label_schema;

/** A task with the channels that somebody has chosen for its project since it was recorded. */
export async function withLanes(task: Workspace): Promise<Workspace> {
  const { lanes } = await schemaOf(task.project.id);
  return { ...task, label_schema: { ...task.label_schema, lanes } };
}

on("put", "/projects/{project_id}/lanes", async ({ ids: [id], body: { lanes } }) => {
  const project = (await answerTo(`/projects/${id}`)) as Schemas["ProjectDetail"];
  project.label_schema.lanes = lanes;
  return project;
});

/** A task as anybody finds it now. */
export async function lookAt(task: string): Promise<Workspace> {
  const known = (await answerTo(`/tasks/${task}`)) as Workspace | undefined;
  if (!known) throw new Refused(404, "not_found", "This task does not exist");
  const look = await withLanes(known);
  const now = decided.get(task);
  if (!now) return look;
  const isBack = now.state === "todo";
  return {
    ...look,
    task: { ...look.task, state: now.state },
    annotations: now.labels,
    turns: now.turns ?? look.turns,
    others: now.sets,
    shown: now.shown,
    returned_because: (isBack && now.comment) || look.returned_because,
    can_change: now.state === "done" || (!isBack && !!now.annotations),
  };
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
  const { project, stage, state, at, comment, returned } = decision;
  const last = decided.get(task);
  const [look, by, { rows, cards, classes }] = await Promise.all([
    lookAt(task),
    whoIsHere(),
    projectOf(project),
  ]);
  const i = rows.findIndex((row) => row.id === task);
  const [row, card] = [rows[i]!, cards[i]!.task];
  const before = { row: { ...row }, card: { ...card }, classes: classes[task]! };
  const [isDone, isBack, isSkipped] = [state === "done", state === "todo", state === "skipped"];
  /** The labels of whoever is here. What they had when they skipped it does not count. */
  const own = isSkipped ? undefined : decision.annotations;
  const labels = own ?? look.annotations;
  if (isBack) {
    card.said = [];
    classes[task] = [];
  } else if (isDone || own) {
    const now = new Map((await inWords(project, labels)).map((s) => [keyOf(s), s]));
    const others = card.said.filter((s) => !now.has(keyOf(s)));
    card.said = [...now].map(([key, said]) => {
      const { people, count } = card.said.find((s) => keyOf(s) === key) ?? { people: [], count: 0 };
      if (!own || people.some((p) => p.id === by.id)) return { ...said, people, count };
      return { ...said, people: [...people, by], count: count + 1 };
    });
    card.said.push(...others.map((s) => ({ ...s, is_final: false })));
    classes[task] = [...new Set(labels.map((l) => l.class_id))];
  } else if (state === "review") card.said = card.said.map((s) => ({ ...s, is_final: false }));
  const annotation_count = isDone || own ? labels.length : row.annotation_count;
  const disputed = card.disputed && !isDone && !isSkipped;
  Object.assign(card, { state, disputed, needs_decision: false, annotation_count });

  // Whoever is here has one piece of work in each stage, and people get back what is not right.
  const mine = {
    user: by,
    stage,
    state: isSkipped ? ("skipped" as const) : ("submitted" as const),
  };
  type Work = { user: Schemas["UserRef"] | null; stage: string };
  const isOther = (work: Work) =>
    !decision.annotations || work.stage !== stage || work.user?.id !== by.id;
  const people = row.people
    .filter(isOther)
    .map((p) => (isBack && p.stage === "annotate" ? { ...p, state: "returned" as const } : p));
  Object.assign(row, {
    ...{ state, annotation_count, updated_at: at, completed_at: isDone ? at : null },
    round: row.round + Number(isBack),
    returns: row.returns + Number(isBack && !decision.action),
    people: decision.annotations ? [...people, mine] : people,
    skip_reason: (isSkipped && comment) || null,
  });
  const goesBack = (s: LabelSet) =>
    isBack && s.stage === "annotate" && (returned?.includes(s.assignment_id) ?? true);
  const sets = look.others
    .filter((s) => !own || isOther(s))
    .map((s) => ({ ...s, is_final: false, state: goesBack(s) ? ("returned" as const) : s.state }));
  if (own)
    sets.push({
      ...{ ...mine, assignment_id: crypto.randomUUID(), origin: null, is_final: false },
      ...{ submitted_at: at, active_ms: 0, annotations: own },
    });
  const seen = own
    ? sets.at(-1)
    : sets.find((s) => s.stage !== "suggest" && s.annotations[0]?.id === labels[0]?.id);
  if (seen) seen.is_final = isDone;
  const undoIt = () => {
    Object.assign(row, before.row);
    Object.assign(card, before.card);
    classes[task] = before.classes;
  };
  decided.set(task, {
    ...{ ...decision, by, sets, labels, before: last, undo: undoIt },
    shown: isDone ? null : (seen?.assignment_id ?? look.shown),
    wasDisputed: before.card.disputed || !!last?.wasDisputed,
  });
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

on("get", "/tasks/{task_id}/labels", async ({ ids: [task] }) => {
  const sets = (await answerTo(`/tasks/${task}/labels`)) as LabelSet[];
  return decided.get(task!)?.sets ?? sets;
});

on("get", "/tasks/{task_id}/history", async ({ ids: [task] }) => {
  const events = (await answerTo(`/tasks/${task}/history`)) as Schemas["HistoryEvent"][];
  const since = allOf(decided.get(task!)).map((d) => {
    const { state, stage, comment = null, at, by: user } = d;
    const did = { todo: "return", skipped: "skip" }[state as string];
    const action = d.action ?? did ?? (stage === "review" ? "accept" : "submit");
    const event = { id: `${task} ${at}`, action, round: 1, user, comment, active_ms: 0 };
    return { ...event, created_at: at, annotations: null };
  });
  return [...events, ...since];
});
