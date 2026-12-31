/** What people judge in a conversation they hold: every answer, every turn, and the whole at the end. */
import { type Asked, letter, type Part } from "../chat/content";
import type { Answers } from "../required";
import { answered, isWriting } from "../turns";
import type { Question, Turn } from "../types";

export const compares = ({ type }: Question): boolean =>
  type === "preference" || type === "ranking";

/** The parts in the order people go through them. Answers count once all of a turn are complete. */
export function partsOfTurns(turns: Turn[], questions: Question[], whole: boolean): Part[] {
  const about = (scope: Question["scope"], wanted: (q: Question) => boolean, target?: string) =>
    questions
      .filter((q) => (q.scope ?? "item") === scope && wanted(q))
      .map(
        (question): Asked =>
          target
            ? { key: `${question.id}@${target}`, question, target }
            : { key: question.id, question },
      );
  const all = () => true;
  const parts = turns.flatMap((turn, i): Part[] => {
    if (isWriting(turn)) return [];
    const given = answered(turn);
    const id = `turns/${i}`;
    return [
      ...given.map((r) => ({
        id: `${id}/responses/${r.id}`,
        name: letter(turn.responses.indexOf(r)),
        questions: about("response", all, `${id}/responses/${r.id}`),
      })),
      {
        id,
        name: `Message ${i + 1}`,
        questions: [
          ...(given.length > 1 ? about("item", compares, id) : []),
          ...(turn.message === null ? [] : about("message", all, id)),
        ],
      },
    ];
  });
  if (whole)
    parts.push({ id: "item", name: "Conclusion", questions: about("item", (q) => !compares(q)) });
  return parts;
}

export const partsOfTurn = (parts: Part[], number: number): Part[] =>
  parts.filter((p) => p.id === `turns/${number}` || p.id.startsWith(`turns/${number}/`));

/** How two answers of a turn compare, when that was asked and said. */
export function verdictOn(part: Part | undefined, answers: Answers) {
  for (const { key, question } of part?.questions ?? []) {
    const value = answers.get(key)?.value;
    if (question.type === "preference" && typeof value === "number") return { question, value };
  }
  return null;
}
