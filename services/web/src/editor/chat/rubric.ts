/**
 * The answer to a question of the type rubric: criteria that somebody writes for this item. What
 * is done to them gives a new list, and the session keeps the lists.
 */
import { readCriterion } from "@/pages/schemas/edits";
import { newId } from "../types";

export interface Written {
  id: string;
  criterion: string;
  description?: string | null;
  points: number;
  tags: string[];
  /** The responses at hand that do what it says, as far as a model said so. */
  met_by?: string[] | null;
  /** A model wrote it, and nobody has taken it yet. */
  suggested?: boolean;
}

/** The criteria in an answer. Of a label that only a model made, nobody has taken any. */
export const readRubric = (value: unknown, isSuggestion: boolean): Written[] =>
  ((value as Partial<Written>[] | undefined) ?? []).map((c) => ({
    ...c,
    id: c.id!,
    criterion: c.criterion ?? "",
    points: c.points ?? 1,
    tags: c.tags ?? [],
    ...(isSuggestion && { suggested: true }),
  }));

export const fresh = (from: Partial<Written> = {}): Written => ({
  id: newId(),
  criterion: "",
  points: 1,
  tags: [],
  ...from,
});

/**
 * Changes one criterion. Whoever writes in it takes it, and in other words it is another one: who
 * meets it has to be asked again.
 */
export const changed = (rubric: Written[], id: string, change: Partial<Written>): Written[] =>
  rubric.map((c) => {
    if (c.id !== id) return c;
    const { suggested, met_by, ...rest } = { ...c, ...change };
    const isNew = change.criterion !== undefined && change.criterion !== c.criterion;
    return {
      ...rest,
      ...(met_by && !isNew && { met_by }),
      ...(suggested && !isNew && { suggested }),
    };
  });

export const without = (rubric: Written[], id: string): Written[] =>
  rubric.filter((c) => c.id !== id);

/** Puts a criterion one place up or down. At the end it stays where it is. */
export function moved(rubric: Written[], id: string, by: 1 | -1): Written[] {
  const at = rubric.findIndex((c) => c.id === id);
  const other = rubric[at + by];
  if (at < 0 || !other) return rubric;
  return rubric.with(at + by, rubric[at]!).with(at, other);
}

/** Puts new criteria below one of them, or at the end. */
export function added(rubric: Written[], below: string | null, more: Written[]): Written[] {
  const at = rubric.findIndex((c) => c.id === below);
  return at < 0 ? [...rubric, ...more] : rubric.toSpliced(at + 1, 0, ...more);
}

/** What a model drafted comes below what is there, without what is there in the same words. */
export function drafted(rubric: Written[], draft: Written[]): Written[] {
  const known = new Set(rubric.map((c) => wordsOf(c)));
  const more = draft.filter((c) => !known.has(wordsOf(c)));
  return [...rubric, ...more.map((c) => ({ ...c, id: newId(), suggested: true }))];
}
const wordsOf = ({ criterion }: Written) => criterion.trim().toLowerCase();

/** Criteria from lines such as "+5 Names a source", for lists that somebody has already. */
export const pasted = (text: string): Written[] =>
  text
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => {
      const { title, weight } = readCriterion(line);
      return fresh({ criterion: title, points: weight });
    });

/** What can be reached: penalties only take away. */
export const reachable = (rubric: Written[]): number =>
  rubric.reduce((sum, c) => sum + Math.max(c.points, 0), 0);

/** "storage, harm" → storage and harm, each once. */
export const tagsIn = (text: string): string[] => [
  ...new Set(
    text
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean),
  ),
];

/** The tags from before that go on with what is typed after the last comma. */
export function tagsFor(text: string, known: string[]): string[] {
  const typed = text
    .slice(text.lastIndexOf(",") + 1)
    .trim()
    .toLowerCase();
  const taken = new Set(tagsIn(text.slice(0, text.lastIndexOf(",") + 1)));
  return known.filter((t) => !taken.has(t) && t.toLowerCase().startsWith(typed) && t !== typed);
}
/** Puts a tag in the place of what is typed after the last comma. */
export const withTag = (text: string, tag: string): string =>
  [...tagsIn(text.slice(0, text.lastIndexOf(",") + 1)), tag].join(", ");

/** What a criterion says about the responses at hand, when it says the same about all of them. */
export function tellsNothing({ met_by }: Written, responses: number): string | null {
  if (!met_by || responses < 2) return null;
  if (met_by.length === responses) return "All do, so it tells nothing apart";
  return met_by.length ? null : "None does, so it tells nothing apart";
}
