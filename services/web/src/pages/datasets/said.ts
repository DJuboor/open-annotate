/** What a set of labels says, in the words of the label schema it was made with. */
import type { Schemas } from "@/api/client";
import { comparedInWords, rubricInWords } from "@/lib/labels";

type Annotation = Schemas["AnnotationOut"];
type LabelSchema = Schemas["LabelSchema"];

export interface Said {
  /** How often each class was labeled, the most frequent first. */
  things: { id: string; name: string; color: string | null; count: number }[];
  answers: { id: string; question: string; answer: string }[];
}

export function said(labels: Annotation[], schema: LabelSchema): Said {
  const classes = new Map(
    [...(schema.classes ?? []), ...(schema.relations ?? [])].map((c) => [c.id, c]),
  );
  const questions = new Map((schema.questions ?? []).map((q) => [q.id, q]));
  const counts = new Map<string, number>();
  const answers: Said["answers"] = [];
  /** Of the criteria that came with an item, how many are met. Each by itself would be a long list. */
  const met = new Map<string, [yes: number, all: number]>();
  for (const { id, kind, class_id, data } of labels) {
    if (kind !== "answer") {
      counts.set(class_id, (counts.get(class_id) ?? 0) + 1);
      continue;
    }
    const question = questions.get(class_id);
    const { value, target } = data as { value: unknown; target?: string | null };
    const isOfMany = typeof value === "boolean" && !!target?.includes("criteria/");
    const place = isOfMany ? target!.replace(/\/?criteria\/.*/, "") : target;
    const title = `${question?.title ?? class_id}${place ? ` (${partOf(place)})` : ""}`;
    if (isOfMany) {
      const [yes, all] = met.get(title) ?? [0, 0];
      met.set(title, [yes + Number(value), all + 1]);
    } else answers.push({ id, question: title, answer: answerInWords(question, value) });
  }
  for (const [question, [yes, all]] of met)
    answers.push({ id: question, question, answer: `Yes to ${yes} of ${all}` });
  return {
    things: [...counts]
      .map(([id, count]) => ({
        id,
        name: classes.get(id)?.name ?? id,
        color: classes.get(id)?.color ?? null,
        count,
      }))
      .sort((a, b) => b.count - a.count),
    answers,
  };
}

export function answerInWords(question: Schemas["Question"] | undefined, value: unknown): string {
  if (question?.type === "rubric") return rubricInWords(value);
  if (question?.type === "preference")
    return comparedInWords(question, Number(value), ["The first", "The second"]);
  if (Array.isArray(value))
    return value
      .map((v) => answerInWords(question, v))
      .join(question?.type === "ranking" ? " > " : ", ");
  if (typeof value === "boolean") return value ? "Yes" : "No";
  return question?.options?.find((o) => o.id === value)?.name ?? String(value);
}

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
