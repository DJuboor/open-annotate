/**
 * What a screen reader says after a key gave an answer or made a label. The focus stays on the
 * work then, so nothing on the page would be read.
 */
import { useEffect } from "react";
import { answerText } from "@/pages/projects/tasks/words";
import { announce } from "@/ui";
import { plainText, readContent, textAt } from "./chat/content";
import { useSession } from "./context";
import type { Label, Labels, Payloads, Workspace } from "./types";

type Item = Workspace["item"];

export function useSpoken(): void {
  const session = useSession();
  useEffect(
    () =>
      session.store.subscribe(({ labels, workspace }, { labels: before }) => {
        const said = labels !== before && changeInWords(before, labels, workspace);
        if (said) announce(said);
      }),
    [session],
  );
}

/** The one thing that changed. Empty for many at once, and for text while somebody types it. */
export function changeInWords(
  before: Labels,
  after: Labels,
  { label_schema: schema, item }: Pick<Workspace, "label_schema" | "item">,
): string {
  const changed = [...after.values()].filter((l) => isNews(l, before.get(l.id)));
  const gone = [...before.values()].filter((l) => !after.has(l.id));
  const label = changed[0] ?? gone[0];
  if (!label || changed.length + gone.length > 1) return "";
  if (label.kind === "answer") {
    const question = schema.questions?.find((q) => q.id === label.class_id);
    if (!question || question.type === "text") return "";
    const answer = answerText(question, gone.length ? null : label.data.value);
    return `${question.title.replace(/(?<=\w)$/, ":")} ${answer}`;
  }
  const things = [...(schema.classes ?? []), ...(schema.relations ?? [])];
  const name = things.find((c) => c.id === label.class_id)?.name ?? label.class_id;
  const all = label.kind === "span" ? `${name}: ${wordsAt(item.content, label.data)}` : name;
  return gone.length ? `Removed ${all}` : all;
}

const isNews = (label: Label, old?: Label): boolean =>
  !old || label.class_id !== old.class_id || (label.kind === "answer" && !isSame(label, old));
const isSame = (a: Label, b: Label): boolean =>
  JSON.stringify((a.data as Payloads["answer"]).value) ===
  JSON.stringify((b.data as Payloads["answer"]).value);

/** The words that a label marks. Its offsets count code points, and not units of UTF-16. */
function wordsAt(content: Item["content"], { start, end, target }: Payloads["span"]): string {
  const text = target ? textAt(readContent(content), target) : String(content?.text ?? "");
  return [...text].slice(start, end).join("");
}

/** What the work is called: something to read by how it begins, and a file by its name. */
export function nameOfWork({ key, content }: Item): string {
  const said = plainText(readContent(content).messages.at(-1)?.content);
  return (String(content?.text ?? "").trim() || said || key).slice(0, 1000);
}
