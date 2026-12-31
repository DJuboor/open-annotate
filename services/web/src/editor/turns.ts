/** The turns of a conversation that somebody holds with models. The server says the same in conversations.py. */
import type { LabelSchema, Labels, Turn, Workspace } from "./types";

/** The answers of a turn that can be judged and gone on with. */
export const answered = (turn: Turn): Turn["responses"] =>
  turn.responses.filter((r) => r.state === "done");

export const isWriting = (turn: Turn): boolean => turn.responses.some((r) => r.state === "writing");

/** What questions are about: the item, with what was said in it. */
export const contentOf = ({
  item,
  turns,
}: Pick<Workspace, "item" | "turns">): Record<string, unknown> | null =>
  turns ? { ...item.content, turns } : item.content;

/**
 * The answer that a conversation goes on with. Somebody chose it, or it follows from the
 * comparison. Between equals it is the first one, which is random, as the order of the answers is.
 */
export function goesOnWith(
  schema: LabelSchema,
  turn: Turn,
  number: number,
  labels: Labels,
): string | undefined {
  const ids = answered(turn).map((r) => r.id);
  if (turn.chosen || ids.length < 2) return turn.chosen ?? ids[0];
  for (const { id, type } of schema.questions ?? []) {
    if (type !== "preference" && type !== "ranking") continue;
    for (const label of labels.values()) {
      if (label.kind !== "answer" || label.class_id !== id) continue;
      if (label.data.target !== `turns/${number}`) continue;
      const { value } = label.data;
      if (type === "preference") return ids[(value as number) > 0 ? 1 : 0];
      const [best = []] = value as string[][];
      return ids.find((i) => best.includes(i));
    }
  }
  return undefined;
}
