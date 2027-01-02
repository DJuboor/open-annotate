/** What a label schema means beyond its types. The server says the same in labels.py. */
import type { Schemas } from "@/api/client";
import { plural } from "./format";

type ObjectClass = Schemas["ObjectClass"];
type Attribute = Schemas["Attribute"];

/** What to call each question on its own: "Helpful: why?" where several ask "Why?". */
export function titlesOf({ questions = [] }: Schemas["LabelSchema"]): Map<string, string> {
  const inside = (title: string) =>
    /^\p{L}\p{Ll}.*\?$/su.test(title) ? title[0]!.toLowerCase() + title.slice(1) : title;
  return new Map(
    questions.map(({ id, title, group }) => {
      const isShared = questions.filter((q) => q.title === title).length > 1;
      return [id, group && isShared ? `${group}: ${inside(title)}` : title];
    }),
  );
}

/** The classes that something can be marked with, so without those that are only headings. */
export const markable = (schema: { classes?: ObjectClass[] }): ObjectClass[] =>
  (schema.classes ?? []).filter((c) => c.kinds.length);

/** The field of a class that holds the words in a box on a page: "text", or the first for text. */
export const wordsField = (attributes: Attribute[] | undefined): Attribute | undefined => {
  const texts = (attributes ?? []).filter((a) => a.type === "text");
  return texts.find((a) => a.id === "text") ?? texts[0];
};

const SECOND_TEXTS = ["as_written", "as_printed", "written", "printed"];

/** The attribute that holds what somebody says in another way, such as "66" for "sixty six". */
export function secondText(attributes: Attribute[] | undefined): Attribute | undefined {
  const texts = (attributes ?? []).filter((a) => a.type === "text");
  const [named] = SECOND_TEXTS.flatMap((id) => texts.filter((a) => a.id === id));
  return texts.find((a) => a.second_text) ?? named;
}

/** The heading of each class that only tells things apart, such as Speaker 1 and Speaker 2. */
export function numberedClasses(schema: { classes?: ObjectClass[] }): Map<string, string> {
  const byId = new Map((schema.classes ?? []).map((c) => [c.id, c]));
  const found = new Map<string, string>();
  for (const { id, parent } of markable(schema)) {
    let above = byId.get(parent ?? "");
    while (above?.kinds.length) above = byId.get(above.parent ?? "");
    if (above?.interchangeable) found.set(id, above.id);
  }
  return found;
}

/** Whether a label is a group that nobody separated, such as a crowd, and not one object. */
export const CROWD = ["crowd", "iscrowd", "is_crowd"];
export const isCrowd = (attributes: Readonly<Record<string, unknown>>): boolean =>
  CROWD.some((name) => attributes[name] === true);

/** What can be said about a class in an item, as in LVIS, where nobody checks all of them. */
export type Remark = "absent" | "not_exhaustive";
export interface ClassList {
  question: Schemas["Question"];
  /** The option that stands for each class. */
  optionOf: ReadonlyMap<string, string>;
}

/** The questions whose options are classes: which are not there, and which are not all marked. */
export function classLists(
  schema: Pick<Schemas["LabelSchema"], "classes" | "questions">,
): Partial<Record<Remark, ClassList>> {
  const classes = markable(schema);
  const byName = new Map(classes.map((c) => [c.name.toLowerCase(), c.id]));
  const ids = new Set(classes.map((c) => c.id));
  const found: Partial<Record<Remark, ClassList>> = {};
  for (const question of schema.questions ?? []) {
    if (question.id !== "absent" && question.id !== "not_exhaustive") continue;
    if (question.type !== "multiselect" || (question.scope ?? "item") !== "item") continue;
    const optionOf = new Map<string, string>();
    for (const { id, name } of question.options ?? []) {
      const owner = ids.has(id) ? id : byName.get(name.toLowerCase());
      if (owner) optionOf.set(owner, id);
    }
    if (optionOf.size === question.options?.length) found[question.id] = { question, optionOf };
  }
  return found;
}

type Comparing = Pick<Schemas["Question"], "max" | "tie">;

/** How much better a response can be, by the number of steps a question has. */
const BETTER: Record<number, string[]> = {
  1: ["better"],
  2: ["slightly better", "clearly better"],
  3: ["slightly better", "better", "much better"],
};

/** Every answer, from the first response being best to the second, such as -1, 0, 1. */
export function comparisons({ max, tie }: Comparing): number[] {
  const most = max ?? 3;
  return Array.from({ length: 2 * most + 1 }, (_, i) => i - most).filter((v) => v || tie !== false);
}

/** An answer in words, such as "A is slightly better". */
export function comparedInWords(
  question: Comparing | undefined,
  value: number,
  [first, second]: readonly [string, string] = ["First", "Second"],
): string {
  if (!value) return "Equally good";
  const better = BETTER[question?.max ?? 3]?.[Math.abs(value) - 1] ?? "better";
  return `${value < 0 ? first : second} is ${better}`;
}

/** When two judgements of a comparison count as the same. Empty where nothing is compared. */
export const whenSame = (schema: Schemas["LabelSchema"]): string =>
  schema.questions?.some((q) => q.type === "preference")
    ? "In a comparison, two answers are the same when both prefer the same response, by however much."
    : "";

/** The steps of a rating question. */
export function steps(field: { min?: number | null; max?: number | null }): number[] {
  const low = field.min ?? 1;
  const high = field.max ?? 5;
  return Array.from({ length: high - low + 1 }, (_, i) => low + i);
}

/** What a question and an attribute both have to choose from. */
export type Asked = Pick<Schemas["Question"], "type" | "options" | "min" | "max">;

/** The answers to choose from. There are none where people write, compare or sort something. */
export function answersOf(
  field: Asked,
): { value: string | boolean | number; name: string; color?: string | null }[] {
  switch (field.type) {
    case "boolean":
      return [
        { value: true, name: "Yes" },
        { value: false, name: "No" },
      ];
    case "select":
    case "multiselect":
      return (field.options ?? []).map((o) => ({ value: o.id, name: o.name, color: o.color }));
    case "rating":
      return steps(field).map((v) => ({ value: v, name: String(v).replace("-", "−") }));
    default:
      return [];
  }
}

/** The answers a question can have, also where two responses are compared. */
export const answersTo = (
  question: Schemas["Question"],
): { value: string | boolean | number; name: string; color?: string | null }[] =>
  question.type === "preference"
    ? comparisons(question).map((value) => ({ value, name: comparedInWords(question, value) }))
    : answersOf(question);

interface Criterion {
  criterion: string;
  points?: number;
}
/** Criteria that somebody wrote as their answer: "8 criteria". */
export const rubricInWords = (value: unknown): string =>
  plural((value as Criterion[]).length, "criterion", "criteria");
/** Each of them on a line of its own, with its points. */
export const criteriaInWords = (value: unknown): string =>
  (value as Criterion[])
    .map((c) => `${String(c.points ?? 1).replace("-", "−")}: ${c.criterion}`)
    .join("\n");

const PARTS: Record<string, string> = {
  messages: "message",
  responses: "response",
  context: "document",
  turns: "turn",
};
/** messages/2 → message 3, responses/a → response A, responses/a/criteria/c3 → response A, criterion c3 */
export function partOf(target: string): string {
  const pairs = target.match(/[^/]+\/[^/]+/g) ?? [target];
  return pairs
    .map((pair) => {
      const [part = "", which = ""] = pair.split("/");
      if (part === "criteria") return `criterion ${which}`;
      const name = /^\d+$/.test(which) ? Number(which) + 1 : which.toUpperCase();
      return `${PARTS[part] ?? part} ${name}`;
    })
    .join(", ");
}
