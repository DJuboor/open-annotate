/** What a project in which people talk with models needs before it can start. */
import type { Schemas } from "@/api/client";
import { count, plural } from "@/lib/format";

export type Rules = Schemas["Talk"];
export type Speaker = Schemas["Speaker"];
type Model = Schemas["ModelOut"];

export const MOST_TOPICS = 1000;

/** What people talk about: topics that somebody writes, or whatever each person likes. */
export type About = { kind: "topics"; text: string; each: number } | { kind: "free"; many: number };

/** One topic per line. Lists copied from elsewhere may have bullets. */
const written = (text: string): string[] =>
  text
    .split("\n")
    .map((line) => line.replace(/^\s*(?:[-*•]|\d{1,3}[.)])\s+/, "").trim())
    .filter(Boolean);

/** The topic of each conversation. All topics come once before one comes again. */
export function topicsOf(about: About): string[] {
  if (about.kind === "free") return Array.from({ length: about.many }, () => "");
  const topics = written(about.text);
  return Array.from({ length: about.each }, () => topics).flat();
}

/** Whether people can talk with a model. A served function says so when it is checked. */
export const canReply = ({ kind, capabilities }: Model): boolean =>
  kind === "openai" || capabilities.some((c) => c.task === "reply");

/** What the results call a model. The server numbers names that are given twice. */
export const nameOf = (speaker: Speaker, models: Model[]): string =>
  speaker.name || models.find((m) => m.id === speaker.model_id)?.name || "A model that is gone";

/** What is missing before people can talk, if anything is. */
export function lacking({ models = [], answers = 2 }: Rules): string | null {
  if (!models.length)
    return answers > 1 ? "Choose who answers, at least two" : "Choose who answers";
  if (models.length < answers)
    return `${count(answers)} answers to a message need ${count(answers - models.length)} more`;
  return null;
}

/** Another number of answers, or of messages, without breaking what depends on it. */
export function withRules(rules: Rules, change: Partial<Rules>): Rules {
  const next = { ...rules, ...change };
  if ((next.min_turns ?? 1) > (next.max_turns ?? 10)) {
    if (change.min_turns) next.max_turns = change.min_turns;
    else next.min_turns = change.max_turns;
  }
  return next;
}

/** "Two of three models answer each message" */
export function whoInWords({ models = [], answers = 2 }: Rules): string {
  if (!models.length) return "No models";
  if (models.length > answers)
    return `${count(answers)} of ${plural(models.length, "model")} answer`;
  return `${plural(models.length, "model")} ${models.length === 1 ? "answers" : "answer"}`;
}

export function lengthInWords({ min_turns: least = 1, max_turns: most = 10 }: Rules): string {
  if (least === most) return plural(most, "message");
  return `${count(least)} to ${plural(most, "message")}`;
}
