/** What a set of labels says, in the words of the label schema it was made with. */
import type { Schemas } from "@/api/client";
import { comparedInWords } from "@/lib/labels";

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
  for (const { id, kind, class_id, data } of labels) {
    if (kind !== "answer") {
      counts.set(class_id, (counts.get(class_id) ?? 0) + 1);
      continue;
    }
    const question = questions.get(class_id);
    const { value, target } = data as { value: unknown; target?: string | null };
    answers.push({
      id,
      question: `${question?.title ?? class_id}${target ? ` (${partOf(target)})` : ""}`,
      answer: answerInWords(question, value),
    });
  }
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
  if (question?.type === "preference")
    return comparedInWords(question, Number(value), ["The first", "The second"]);
  if (Array.isArray(value))
    return value
      .map((v) => answerInWords(question, v))
      .join(question?.type === "ranking" ? " > " : ", ");
  if (typeof value === "boolean") return value ? "Yes" : "No";
  return question?.options?.find((o) => o.id === value)?.name ?? String(value);
}

/** messages/2 → message 3, responses/a → response A */
export function partOf(target: string): string {
  const [part, which = ""] = target.split("/");
  const name = { messages: "message", responses: "response", context: "document" }[part!] ?? part;
  return `${name} ${/^\d+$/.test(which) ? Number(which) + 1 : which.toUpperCase()}`;
}
