/** To whom work is sent back, when several people labeled the same item. */
import type { Schemas } from "@/api/client";

type LabelSet = Schemas["LabelSet"];
type Made = Pick<Schemas["AnnotationOut"], "id" | "class_id" | "kind" | "data" | "attributes">;

/** The people whose finished labels are under review. */
export const authorsIn = (others: LabelSet[]): LabelSet[] =>
  others.filter((s) => s.stage === "annotate" && s.state === "submitted");

/** The authors who have to look again: those whose labels are not what the reviewer made of them. */
export function toLookAgain(authors: LabelSet[], now: Made[]): LabelSet[] {
  const wanted = written(now);
  return authors.filter((s) => written(s.annotations) !== wanted);
}

/** The same text for the same labels, however they are called and in whichever order they lie. */
function written(labels: Made[]): string {
  const byId = new Map(labels.map((l) => [l.id, l]));
  const one = (label: Made): string => {
    const { class_id, kind, attributes } = label;
    let data: object = label.data;
    if (kind === "relation") {
      const { source, target } = label.data as { source: string; target: string };
      const [from, to] = [source, target].map((id) => byId.get(id));
      data = { source: from && one(from), target: to && one(to) };
    }
    return JSON.stringify(plain({ class_id, kind, data, attributes }));
  };
  return labels.map(one).sort().join("\n");
}

/** Without what is empty, the reasons that somebody wrote, and the order of the names. */
function plain(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(plain);
  if (value === null || typeof value !== "object") return value;
  return Object.entries(value)
    .filter(([name, v]) => v != null && name !== "note")
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([name, v]) => [name, plain(v)]);
}
