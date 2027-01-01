/** The score of a rubric, worked out like rubric_scores in the server's agreement.py. */
import type { Answers } from "../required";
import type { Question } from "../types";
import type { Asked } from "./content";

export interface Score {
  reached: number;
  /** What the criteria answered so far could give at best. Penalties do not add to it. */
  possible: number;
}

/**
 * Whether the server counts an answer: it has points and a scale with two ends. Those of the label
 * schema need a group as well, and criteria that came with the item do not.
 */
export const isCounted = ({ question: q, criterion }: Asked): boolean =>
  (!!q.group || !!criterion) && !!q.weight && shareOfScale(q, q.min ?? 0) !== null;

/** Where an answer lies between the worst (0) and the best (1) one. */
function shareOfScale({ type, min, max }: Question, value: unknown): number | null {
  if (type === "boolean") return value ? 1 : 0;
  if ((type !== "rating" && type !== "number") || min == null || max == null || max <= min)
    return null;
  return ((value as number) - min) / (max - min);
}

export function scoreOf(criteria: Asked[], answers: Answers): Score | null {
  let score: Score | null = null;
  for (const asked of criteria) {
    const { key, question } = asked;
    const answer = answers.get(key);
    const share = answer && isCounted(asked) ? shareOfScale(question, answer.value) : null;
    if (share === null) continue;
    score ??= { reached: 0, possible: 0 };
    score.reached += question.weight! * share;
    score.possible += Math.max(question.weight!, 0);
  }
  return score;
}

const points = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });
const signed = new Intl.NumberFormat("en-US", {
  maximumFractionDigits: 2,
  signDisplay: "exceptZero",
});
const minus = (text: string) => text.replace("-", "−");

export const scoreText = ({ reached, possible }: Score): string =>
  // Where there are only penalties, nothing can be reached.
  minus(points.format(reached)) + (possible ? ` of ${points.format(possible)}` : "");
/** What a question adds to the score at best, or takes from it: +5 points. */
export const weightText = (weight: number): string =>
  `${minus(signed.format(weight))} ${Math.abs(weight) === 1 ? "point" : "points"}`;
