/** What people judge in a conversation they hold: every answer, every turn, and the whole of it. */
import { type Asked, askedOfCriteria, type Criterion, letter, type Part } from "../chat/content";
import type { Chat } from "../chat/context";
import { isWriting } from "../turns";
import type { Question, Turn } from "../types";

const compares = ({ type }: Question): boolean => type === "preference" || type === "ranking";
/** Whether it is asked once about the conversation, and not about each message. */
export const isAboutAll = (q: Question): boolean => (q.scope ?? "item") === "item" && !compares(q);

/**
 * What is asked about one turn: about each of its answers, and about all of them. Whichever the
 * label schema asks first comes first.
 */
export function partsOfTurn(turn: Turn, number: number, questions: Question[]): Part[] {
  const id = `turns/${number}`;
  const part = (target: string, name: string, wanted: (q: Question) => boolean): Part => ({
    id: target,
    name,
    questions: questions
      .filter(wanted)
      .map((question): Asked => ({ key: `${question.id}@${target}`, question, target })),
  });
  const given = turn.responses.filter((r) => r.state !== "failed");
  const own = part(
    id,
    `Message ${number + 1}`,
    (q) =>
      ((q.scope ?? "item") === "item" && compares(q) && given.length > 1) ||
      (q.scope === "message" && turn.message !== null),
  );
  const each = given.map((r) =>
    part(
      `${id}/responses/${r.id}`,
      letter(turn.responses.indexOf(r)),
      (q) => q.scope === "response",
    ),
  );
  const first = questions.find((q) => !isAboutAll(q));
  return first?.scope === "response" ? [...each, own] : [own, ...each];
}

/** The parts in the order people go through them. Answers count once all of a turn are complete. */
export function partsOfTurns(
  turns: Turn[],
  questions: Question[],
  rubric: Criterion[] = [],
): Part[] {
  const parts = turns.flatMap((turn, i) =>
    isWriting(turn)
      ? [{ id: `turns/${i}`, name: `Message ${i + 1}`, questions: [] }]
      : partsOfTurn(turn, i, questions),
  );
  const whole: Asked[] = [
    ...askedOfCriteria(questions, rubric),
    ...questions.filter(isAboutAll).map((question) => ({ key: question.id, question })),
  ];
  return whole.length ? [...parts, { id: "item", name: "Overall", questions: whole }] : parts;
}

/** Whether a project asks about every answer, which takes a column for each of them. */
export const asksEach = (questions: Question[]): boolean =>
  questions.some((q) => q.scope === "response");

/** A message on its way, whose answers nobody has written yet. */
export const newTurn = (message: string | null, answers: number): Turn => ({
  message,
  responses: Array.from({ length: answers }, (_, i) => ({
    id: "abcd"[i]!,
    state: "writing",
    content: "",
  })),
  chosen: null,
  rewritten: null,
  created_at: new Date().toISOString(),
});

/** A turn as the questions about it see it: its answers are the responses of a chat. */
export const asChat = ({ responses }: Turn): Pick<Chat, "content" | "order"> => ({
  content: {
    topic: null,
    messages: [],
    responses: responses.filter((r) => r.state !== "failed"),
    context: [],
    reference: null,
    rubric: [],
  },
  order: responses,
});
