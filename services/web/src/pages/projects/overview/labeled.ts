/** What was labeled in a project, sorted for reading: classes, relations, and answers. */
import type { Schemas } from "@/api/client";
import { count, plural } from "@/lib/format";
import { answersTo, classLists, markable, titlesOf } from "@/lib/labels";
import { tasksAt } from "../parts";

type Stats = Pick<Schemas["ProjectStats"], "classes" | "numbers">;
type Schema = Schemas["LabelSchema"];
type Question = Schemas["Question"];

/** A class or an answer, and how often it was used in finished work. */
export interface Used {
  id: string;
  name: string;
  color: string | null;
  count: number;
  /** In how many items. */
  tasks: number;
  /** The items that have it. */
  to: string;
}

/** Things of one kind that are counted together. */
export interface Tally {
  /** For the address: classes, relations, or a question. */
  id: string;
  rows: Used[];
  total: number;
}

export interface Answers extends Tally {
  question: Question;
  /** Of one answer each, so the shares add up to the whole. */
  isWhole: boolean;
}

export interface Labeled {
  classes: Tally;
  relations: Tally;
  answers: Answers[];
  numbers: { question: Question; spread: Schemas["NumberSpread"] }[];
  /** Texts, orders, and lists of what was looked for: what they say would not fit a picture. */
  others: { id: string; title: string; count: number; to: string }[];
  /** Questions that nobody answered. */
  open: string[];
}

/** Fewer labels than this are hardly enough to learn a class from. */
export const RARE = 10;

const tally = (id: string, rows: Used[]): Tally => ({
  id,
  rows,
  total: rows.reduce((sum, r) => sum + r.count, 0),
});

export function labeled(stats: Stats, schema: Schema, projectId: string): Labeled {
  const counted = new Map(stats.classes.map((c) => [`${c.class_id}:${c.value ?? ""}`, c]));
  const usedOf = (id: string, value: string, name: string, color?: string | null): Used => {
    const found = counted.get(`${id}:${value}`);
    const filter = value ? { answer: `${id}:${value}` } : { class: id };
    return {
      id: value || id,
      name,
      color: color ?? null,
      count: found?.count ?? 0,
      tasks: found?.task_count ?? 0,
      to: tasksAt(projectId, { ...filter, state: "done" }),
    };
  };
  const answers: Answers[] = [];
  const numbers: Labeled["numbers"] = [];
  const others: Labeled["others"] = [];
  const open: string[] = [];
  const titles = titlesOf(schema);
  const lists = new Set(Object.values(classLists(schema)).map((list) => list.question.id));
  for (const question of schema.questions ?? []) {
    const { id, type } = question;
    const spread = stats.numbers.find((n) => n.question_id === id);
    const choices = answersTo(question);
    const found = tally(
      id,
      choices.length
        ? choices.map((a) => usedOf(id, String(a.value), a.name, a.color))
        : [usedOf(id, "", question.title)],
    );
    if (!found.total) open.push(titles.get(id)!);
    else if (spread) numbers.push({ question, spread });
    else if (choices.length && !lists.has(id))
      answers.push({ ...found, question, isWhole: type !== "multiselect" });
    else {
      const to = tasksAt(projectId, { class: id, state: "done" });
      others.push({ id, title: titles.get(id)!, count: found.total, to });
    }
  }
  const marks = markable(schema).map((c) => usedOf(c.id, "", c.name, c.color));
  const relations = (schema.relations ?? []).map((r) => usedOf(r.id, "", r.name, r.color));
  return {
    classes: tally("classes", marks),
    relations: tally("relations", relations),
    answers,
    numbers,
    others,
    open,
  };
}

/** Sorted by how often each was used. Those with the same number keep the order of the schema. */
export const byCount = (rows: Used[]): Used[] => rows.toSorted((a, b) => b.count - a.count);

/** The long tail in one sentence, where there is one. */
export function tailInWords({ id, rows, total }: Tally, one: string, many: string): string | null {
  const never = rows.filter((r) => !r.count).length;
  const rare = rows.filter((r) => r.count < RARE).length;
  if (!total || !rare) return null;
  // Where everything is rare, as at the start, only what nobody used is worth a word.
  const isAll = rare === rows.length;
  if (isAll && !never) return null;
  const of = (n: number) => `${count(n)} of ${plural(rows.length, one, many)}`;
  if (id !== "classes") {
    const were = rare === 1 ? "was" : "were";
    if (isAll || never === rare) return `${of(never)} ${never === 1 ? "was" : "were"} never used.`;
    return `${of(rare)} ${were} used fewer than ${RARE} times${never ? `, ${count(never)} of them never` : ""}.`;
  }
  const have = rare === 1 ? "has" : "have";
  if (isAll || never === rare) return `${of(never)} ${never === 1 ? "has" : "have"} no labels.`;
  return `${of(rare)} ${have} fewer than ${RARE} labels${never ? `, ${count(never)} of them none` : ""}.`;
}
