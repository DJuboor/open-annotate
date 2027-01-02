/** What comes after what, such as the blocks of a page, kept as relations between labels. */
import { linkOf } from "./same";
import type { Draft } from "./session";
import type { Label, LabelSchema, Labels, RelationType } from "./types";

/** The relation that orders a page. */
export const orderRelation = (schema: LabelSchema): RelationType | undefined =>
  schema.relations?.find((r) => r.means === "order");

export type Link = Extract<Label, { kind: "relation" }>;

export function linksOf(labels: Iterable<Label>, type: string): Link[] {
  return [...labels].filter((l) => l.kind === "relation" && l.class_id === type) as Link[];
}

/** What is read after each other, one list for each chain of links. */
export function chainsOf(links: readonly Link[]): string[][] {
  const next = new Map<string, string>();
  const targets = new Set<string>();
  for (const { data } of links) {
    if (!next.has(data.source)) next.set(data.source, data.target);
    targets.add(data.target);
  }
  const seen = new Set<string>();
  const walk = (start: string) => {
    const chain: string[] = [];
    for (let id: string | undefined = start; id && !seen.has(id); id = next.get(id)) {
      seen.add(id);
      chain.push(id);
    }
    return chain;
  };
  const starts = [...next.keys()].filter((id) => !targets.has(id)).map(walk);
  const circles = [...next.keys()].map(walk); // which have no start
  return [...starts, ...circles].filter((chain) => chain.length);
}

/** The number of each label in its chain, starting at 1. */
export function stepsOf(links: readonly Link[]): Map<string, number> {
  return new Map(chainsOf(links).flatMap((chain) => chain.map((id, at) => [id, at + 1] as const)));
}

/**
 * Puts one label after another. Within a chain it moves there, and the chain keeps all others.
 * Otherwise, as each has one before and one after it, links that say something else go.
 */
export function follow(
  draft: Draft,
  labels: Labels,
  type: string,
  before: string,
  after: string,
  source: Label["source"] = "human",
): void {
  const links = linksOf(labels.values(), type);
  const next = new Map(links.map(({ data }) => [data.source, data.target]));
  if (next.get(before) === after) return;
  const join = (from?: string, to?: string) =>
    from && to && draft.put({ ...linkOf(type, from, to), source });
  const isMove = chainsOf(links).some((ids) => ids.includes(before) && ids.includes(after));
  for (const { id, data } of links)
    if (data.source === before || data.target === after || (isMove && data.source === after))
      draft.remove(id);
  join(before, after);
  if (!isMove) return;
  join(after, next.get(before));
  join(links.find(({ data }) => data.target === after)?.data.source, next.get(after));
}
