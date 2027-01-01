/** Kinds of answers, and new questions from what people type. */
import {
  ClipboardList,
  Hash,
  ListChecks,
  ListOrdered,
  type LucideIcon,
  Scale,
  SlidersHorizontal,
  SquareCheck,
  TextCursorInput,
  ToggleLeft,
} from "lucide-react";
import { idFor, type Question, readCriterion, readField } from "./edits";

export const TYPES: Record<Question["type"], { name: string; note: string; icon: LucideIcon }> = {
  boolean: { name: "Yes or no", note: "One click, and the easiest to agree on", icon: ToggleLeft },
  select: { name: "One of", note: "One choice from a list", icon: SquareCheck },
  multiselect: { name: "Several of", note: "Any number of choices", icon: ListChecks },
  rating: { name: "Rating", note: "A step on a scale, such as 1 to 5", icon: SlidersHorizontal },
  number: { name: "Number", note: "A count or a measurement", icon: Hash },
  text: { name: "Text", note: "Written in their own words", icon: TextCursorInput },
  preference: { name: "Compare", note: "Which of two responses is better", icon: Scale },
  rubric: {
    name: "Rubric",
    note: "Criteria with points, by which others grade the responses",
    icon: ClipboardList,
  },
  ranking: { name: "Rank", note: "Responses from best to worst", icon: ListOrdered },
};

const linesOf = (text: string) => text.split(/\r?\n/).filter((l) => l.trim());

/** One question from each line, such as "Weather: sun, rain". */
export function questionsFrom(
  text: string,
  taken: Set<string>,
  more: Partial<Question> = {},
): Question[] {
  return linesOf(text).map((line) => {
    const { name, ...answer } = readField(line.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, ""));
    const id = idFor(name, taken);
    taken.add(id);
    return { id, title: name, ...answer, required: true, ...more };
  });
}

/** One criterion of a rubric from each line, such as "+5 Names a source" or "-10 Is rude". */
export function criteriaFrom(
  text: string,
  taken: Set<string>,
  more: Partial<Question>,
): Question[] {
  return linesOf(text).map((line) => {
    const { title, weight } = readCriterion(line);
    const { name, type, min, max } = readField(title);
    const rating = type === "rating" ? { type, min, max } : { type: "boolean" as const };
    const id = idFor(rating.type === "rating" ? name : title, taken);
    taken.add(id);
    return {
      id,
      title: rating.type === "rating" ? name : title,
      ...rating,
      weight,
      required: true,
      ...more,
    };
  });
}
