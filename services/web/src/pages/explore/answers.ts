/** The answers to choose from about a task that needs a decision. */
import type { Schemas } from "@/api/client";
import { choicesOf } from "@/editor/panels/answerKeys";
import { answersOf, answersTo } from "@/lib/labels";
import { answerInWords } from "../datasets/said";
import type { DoubtTask, Side } from "./doubts";
import { givenIn, same } from "./Piles";

type Question = Schemas["Question"];

export interface Answer {
  value: unknown;
  name: string;
  color?: string | null;
  count?: number;
  people?: DoubtTask["said"][number]["people"];
  key: string;
}

const MOST = 9;

export const nameOf = (question: Question | undefined, value: unknown): string =>
  value === null ? "No answer" : answerInWords(question, value) || "None of them";

export const colorOf = (question: Question | undefined, value: unknown): string | null =>
  question?.options?.find((o) => o.id === value)?.color ?? null;

/**
 * What the group is about, what people said and what is proposed, in the order in which the
 * question lists its answers and with the keys that these have in the editor.
 */
export function answersFor(
  task: DoubtTask,
  question: Question | undefined,
  sides: [Side, Side] | undefined,
): Answer[] {
  const given = givenIn(task);
  const values = sides ? sides.map((s) => s.value) : [];
  const both = sides && bothOf(question, sides);
  if (both) values.push(both);
  if (!sides && task.silent && !question?.required) values.push(null);
  for (const value of [...given.map((s) => s.value), task.proposed, task.suggested])
    if (value !== null && !values.some((v) => same(v, value))) values.push(value);
  const found = values.slice(0, MOST).map((value) => {
    const said = given.find((s) => same(s.value, value));
    return {
      value,
      name: both === value ? "Both" : (said?.text ?? nameOf(question, value)),
      color: colorOf(question, value),
      count: said?.count ?? (value === null ? task.silent : 0),
      people: said?.people,
    };
  });
  const places = placesIn(question);
  const placeOf = (value: unknown) => {
    const at = places.findIndex((p) => same(p.value, value));
    return at < 0 ? places.length : at;
  };
  found.sort((a, b) => placeOf(a.value) - placeOf(b.value));
  // A long list has no keys in the editor, and neither have words that somebody wrote.
  const isFree = !places.some((p) => p.key);
  const letters = [..."abcdefgh"];
  return found.map((answer, i) => ({
    ...answer,
    key: isFree ? String(i + 1) : (places[placeOf(answer.value)]?.key ?? letters.shift()!),
  }));
}

/** Every single answer to a question, with its key in the editor. */
function placesIn(question: Question | undefined): { value: unknown; key?: string }[] {
  if (!question) return [];
  if (question.type === "preference")
    return answersTo(question).map(({ value }, i) => ({ value, key: String(i + 1) }));
  const choices = choicesOf(question);
  return question.type === "multiselect"
    ? choices.map(({ value, key }) => ({ value: [value], key }))
    : choices;
}

/** The two sides together, where several answers can be right and neither has to stand alone. */
function bothOf(question: Question | undefined, sides: [Side, Side]): string[] | null {
  if (question?.type !== "multiselect") return null;
  const chosen = sides.map((s) => (s.value ?? []) as string[]);
  const options = (question.options ?? []).filter((o) => chosen.some((ids) => ids.includes(o.id)));
  if (options.some((o) => o.alone) || chosen.some((ids) => ids.length === options.length))
    return null;
  return options.map((o) => o.id);
}

/** What else a question can be answered with. Of several options any can be part of the answer. */
export const othersOf = (question: Question | undefined, given: Answer[]) =>
  question
    ? answersOf(question).filter(
        (a) => question.type === "multiselect" || !given.some((g) => same(g.value, a.value)),
      )
    : [];
