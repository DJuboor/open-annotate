/**
 * What still has to be filled in before a task can be submitted. The server decides (see
 * SchemaChecker.missing in checks.py); this copy lets people see it while they work.
 */
import type { Schemas } from "@/api/client";
import { answered } from "./turns";
import {
  type Attribute,
  isSuggestion,
  isTrack,
  type Label,
  type LabelProblem,
  type LabelSchema,
  type Labels,
  type Question,
  type Turn,
} from "./types";

type Condition = Schemas["ShowIf"] | null | undefined;

const isEmpty = (value: unknown): boolean =>
  value == null || value === "" || (Array.isArray(value) && value.length === 0);

/** Whether a field with a condition applies, given the values of the fields next to it. */
export function isShown(condition: Condition, read: (field: string) => unknown): boolean {
  if (!condition) return true;
  const value = read(condition.field);
  const values = Array.isArray(value) ? value : [value];
  return values.some((v) => (condition.any_of as unknown[]).includes(v));
}

/** The attributes of a label that apply right now. */
export function shownAttributes(
  attributes: Attribute[] | undefined,
  label: Pick<Label, "attributes">,
): Attribute[] {
  return (attributes ?? []).filter((a) => isShown(a.show_if, (f) => label.attributes[f]));
}

/**
 * Where a required attribute is still empty, or has an option that is gone: at a keyframe of a track, or null for the label as a
 * whole. undefined when nothing is left to do.
 */
export function leftAt(attribute: Attribute, label: Label): number | null | undefined {
  const isLeft = (values: Record<string, unknown>) =>
    isShown(attribute.show_if, (f) => values[f]) &&
    ((attribute.required && isEmpty(values[attribute.id])) ||
      goneOptions(attribute, values[attribute.id]).length > 0);
  if (!attribute.per_frame || !isTrack(label.data))
    return isLeft(label.attributes) ? null : undefined;
  return label.data.keyframes.find(
    (k) => !k.hidden && isLeft({ ...label.attributes, ...k.attributes }),
  )?.frame;
}

/** What people chose that is not among the options any more, because the label schema changed. */
export function goneOptions(field: Attribute | Question, value: unknown): string[] {
  if (field.type !== "select" && field.type !== "multiselect") return [];
  const offered = new Set(field.options?.map((o) => o.id));
  return isEmpty(value)
    ? []
    : [value]
        .flat()
        .map(String)
        .filter((v) => !offered.has(v));
}

/**
 * What is left to do in a rubric that somebody writes, see `_unfinished` in checks.py.
 *
 * @param isDraft A model wrote all of it, and nobody has taken a criterion yet.
 */
export function unfinished({ title }: Question, value: unknown, isDraft = false): string | null {
  const rubric = (value ?? []) as { criterion?: string; suggested?: boolean }[];
  const blank = rubric.findIndex((c) => !c.criterion?.trim());
  if (blank >= 0) return `Write or remove criterion ${blank + 1} of “${title}”`;
  const left = rubric.filter((c) => isDraft || c.suggested).length;
  if (!left) return null;
  const what = left === 1 ? "the criterion" : `the ${left} criteria`;
  return `Take or remove ${what} that a model suggested for “${title}”`;
}

const NO_CLASS = "This class is not used any more";
const NO_LINK = "A link is of a kind that is not used any more";

/** Whether a model heard somebody without knowing who it is, so that a person has to say it. */
export const needsSpeaker = ({ class_id, kind }: Pick<Label, "class_id" | "kind">): boolean =>
  !class_id && kind === "segment";

/**
 * Labels that the label schema, which changed since, has no place for any more. Answers are not
 * among them, because submitting leaves out those that nobody asks for: see stillAsked.
 */
export function outdated(schema: LabelSchema, labels: Iterable<Label>): LabelProblem[] {
  const classes = new Map(schema.classes?.map((c) => [c.id, c.kinds]));
  const relations = new Set(schema.relations?.map((r) => r.id));
  return [...labels].flatMap(({ id, class_id, kind }) => {
    if (kind === "answer" || needsSpeaker({ class_id, kind })) return [];
    const [fits, message] =
      kind === "relation"
        ? [relations.has(class_id), NO_LINK]
        : [classes.get(class_id)?.includes(kind), NO_CLASS];
    return fits ? [] : [{ annotation_id: id, field: "class_id", message }];
  });
}

/** Whether another class would make an outdated label fit. Links can only go. */
export const hasClass = ({ kind }: Label): boolean => kind !== "answer" && kind !== "relation";

/**
 * In a conversation that people hold themselves, what they write and what the models answer is
 * asked about at every turn, and everything else once at the end.
 */
function targetsInTurns({ scope, type }: Question, turns: Turn[]): (string | undefined)[] {
  switch (scope ?? "item") {
    case "message":
      return turns.flatMap((t, i) => (t.message === null ? [] : [`turns/${i}`]));
    case "response":
      return turns.flatMap((t, i) => answered(t).map((r) => `turns/${i}/responses/${r.id}`));
    case "context":
      return [];
    default:
      if (type !== "preference" && type !== "ranking") return [undefined];
      return turns.flatMap((t, i) => (answered(t).length > 1 ? [`turns/${i}`] : []));
  }
}

/** The parts of an item a question is asked about; undefined is the item as a whole. */
export function targetsOf(
  question: Question,
  content: Record<string, unknown> | null,
): (string | undefined)[] {
  const list = (key: string) => (content?.[key] ?? []) as Record<string, unknown>[];
  if (question.scope === "criterion") {
    const judged = list("responses").map((r) => `responses/${r.id}/`);
    const parts = judged.length ? judged : [""];
    return list("rubric").flatMap((c) => parts.map((part) => `${part}criteria/${c.id}`));
  }
  if (content?.turns) return targetsInTurns(question, content.turns as Turn[]);
  switch (question.scope ?? "item") {
    case "message":
      return list("messages").flatMap((m, i) => (m.role === "assistant" ? [`messages/${i}`] : []));
    case "response":
      return list("responses").map((r) => `responses/${r.id}`);
    case "context":
      return list("context").map((_, i) => `context/${i}`);
    default:
      return [undefined];
  }
}

export type Answers = ReadonlyMap<string, Extract<Label, { kind: "answer" }>["data"]>;

/** What an answer is found by: its question, and the part of the item that it is about. */
export const key = (question: string, target?: string | null) =>
  target ? `${question}@${target}` : question;

/** All answers, to look up by question and target. */
export function answersIn(labels: Labels): Answers {
  const answers = new Map();
  for (const label of labels.values()) {
    if (label.kind === "answer") answers.set(key(label.class_id, label.data.target), label.data);
  }
  return answers;
}

export const answerIn = (answers: Answers, question: string, target?: string) =>
  answers.get(key(question, target));

/** Whether an answer comes from a model and nobody has said yet that it is right. */
export function isSuggested(answer: Label["data"] | undefined, labels: Labels): boolean {
  if (!answer) return false;
  for (const label of labels.values()) if (label.data === answer) return isSuggestion(label);
  return false;
}

/** Whether a question applies. Its condition may look at the same part, its turn or the whole. */
export function isAsked(question: Question, answers: Answers, target?: string): boolean {
  const turn = target?.startsWith("turns/") ? target.split("/", 2).join("/") : target;
  return isShown(
    question.show_if,
    (field) =>
      (
        answerIn(answers, field, target) ??
        answerIn(answers, field, turn) ??
        answerIn(answers, field)
      )?.value,
  );
}

/**
 * The parts of an item a question is asked about, up to an answer that ends it, such as the first
 * mistake of a solution.
 */
export function askedTargets(
  question: Question,
  content: Record<string, unknown> | null,
  answers: Answers,
): (string | undefined)[] {
  const targets = targetsOf(question, content);
  const last = targets.findIndex((t) => isLast(question, answerIn(answers, question.id, t)?.value));
  return last < 0 ? targets : targets.slice(0, last + 1);
}

/** Whether the messages after one with this answer need none. */
export const isLast = (question: Question, value: unknown): boolean =>
  [value].flat().some((v) => (question.stop_after as unknown[] | undefined)?.includes(v));

/**
 * Labels without the answers to questions that are gone or do not apply, now that another answer
 * changed. Submitting leaves them out. See SchemaChecker.still_asked in checks.py.
 */
export function stillAsked(
  schema: LabelSchema,
  content: Record<string, unknown> | null,
  labels: Labels,
): Labels {
  const answers = answersIn(labels);
  const asked = new Set(
    schema.questions?.flatMap((q) =>
      askedTargets(q, content, answers)
        .filter((target) => isAsked(q, answers, target))
        .map((target) => key(q.id, target)),
    ),
  );
  const gone = [...labels.values()].filter(
    (l) => l.kind === "answer" && !asked.has(key(l.class_id, l.data.target)),
  );
  if (!gone.length) return labels;
  const kept = new Map(labels);
  for (const { id } of gone) kept.delete(id);
  // Without one answer, a question that depended on it does not apply either.
  return stillAsked(schema, content, kept);
}

export function missing(
  schema: LabelSchema,
  content: Record<string, unknown> | null,
  labels: Labels,
): LabelProblem[] {
  const problems = outdated(schema, labels.values());
  const classes = new Map(schema.classes?.map((c) => [c.id, c]));
  const needed = schema.relations?.filter((r) => r.required) ?? [];
  const started = new Set(
    needed.length
      ? [...labels.values()].flatMap((l) =>
          l.kind === "relation" ? `${l.class_id} ${l.data.source}` : [],
        )
      : [],
  );
  for (const label of labels.values()) {
    const owner = classes.get(label.class_id);
    if (needsSpeaker(label))
      problems.push({ annotation_id: label.id, field: "class_id", message: "Say who speaks here" });
    for (const attribute of owner?.attributes ?? []) {
      const frame = leftAt(attribute, label);
      if (frame === undefined) continue;
      problems.push({
        annotation_id: label.id,
        field: attribute.id,
        message: `${owner!.name} needs ${attribute.name}${frame === null ? "" : ` in frame ${frame}`}`,
      });
    }
    for (const relation of owner ? needed : []) {
      if (relation.source?.length && !relation.source.includes(owner!.id)) continue;
      if (started.has(`${relation.id} ${label.id}`)) continue;
      const message = `${owner!.name} needs “${relation.name}”`;
      problems.push({ annotation_id: label.id, field: relation.id, message });
    }
  }
  const answers = answersIn(stillAsked(schema, content, labels));
  for (const question of schema.questions ?? []) {
    for (const target of askedTargets(question, content, answers)) {
      if (!isAsked(question, answers, target)) continue;
      const answer = answerIn(answers, question.id, target);
      const field = key(question.id, target);
      const left =
        question.type === "rubric" &&
        unfinished(question, answer?.value, isSuggested(answer, labels));
      if (question.required && isEmpty(answer?.value)) {
        problems.push({ annotation_id: null, field, message: `Answer “${question.title}”` });
      } else if (goneOptions(question, answer?.value).length) {
        problems.push({ annotation_id: null, field, message: `Answer “${question.title}” again` });
      } else if (left) {
        problems.push({ annotation_id: null, field, message: left });
      } else if (question.explain && answer && !answer.note) {
        problems.push({
          annotation_id: null,
          field,
          message: `Give a reason for “${question.title}”`,
        });
      }
    }
  }
  return problems;
}
