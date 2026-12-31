/** The one question that is asked about every message, and whether a chat is gone through in steps. */

import { choicesOf } from "../panels/answerKeys";
import type { Question } from "../types";
import { type ChatContent, stepsOf, wordsOf } from "./content";

/**
 * The question to say once above all messages, when a few short buttons answer it. Repeated below
 * every line of a solution, it would take more room than the solution.
 */
export function leadOf(questions: Question[]): Question | null {
  const first = questions.find((q) => q.scope === "message");
  if (!first || first.type === "multiselect") return null;
  if (first.show_if || first.explain || first.weight != null) return null;
  const choices = choicesOf(first);
  const short = choices.map((c) => c.name).join("").length <= 24;
  return choices.length > 1 && choices.length <= 5 && short ? first : null;
}

export const LONG = 12; // more steps than this get a list, and are read one at a time
const LINES = 600; // characters of a step, at most, that still belongs to a text to read on

/**
 * Whether people go through a chat one step at a time. That is for long ones with questions about
 * single messages or with tools. Any other conversation is read from top to bottom.
 */
export function isTrace({ messages, responses }: ChatContent, questions: Question[]): boolean {
  const usesTools = messages.some((m) => m.role === "tool" || m.tool_calls?.length);
  if (stepsOf(messages).length + responses.length <= LONG) return false;
  if (!usesTools && !questions.some((q) => q.scope === "message")) return false;
  // Many short steps, such as the lines of a proof, make sense only below each other.
  const size = messages.reduce((sum, m) => sum + wordsOf(m).length, 0);
  const isOneText =
    !usesTools &&
    messages.length <= 80 &&
    size <= messages.length * LINES &&
    messages.every((m) => !m.name);
  return !(leadOf(questions) && isOneText);
}
