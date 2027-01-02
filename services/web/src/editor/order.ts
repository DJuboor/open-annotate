/** What comes after what, such as the blocks of a page, kept as relations between labels. */
import type { Draft } from "./session";
import type { Label, LabelSchema, Labels, RelationType } from "./types";
import { newId } from "./types";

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
 * Puts one label after another. Each has one before and one after it, so links that say
 * something else go. Returns false when the second comes earlier in the same chain.
 */
export function follow(
  draft: Draft,
  labels: Labels,
  type: string,
  before: string,
  after: string,
  source: Label["source"] = "human",
): boolean {
  const links = linksOf(labels.values(), type);
  const next = new Map(links.map(({ data }) => [data.source, data.target]));
  const seen = new Set<string>();
  for (let id: string | undefined = after; id && !seen.has(id); id = next.get(id)) {
    if (id === before) return false;
    seen.add(id);
  }
  if (next.get(before) === after) return true;
  for (const { id, data } of links)
    if (data.source === before || data.target === after) draft.remove(id);
  draft.put({
    id: newId(),
    class_id: type,
    kind: "relation",
    data: { source: before, target: after },
    attributes: {},
    source,
    confidence: null,
    edited: false,
  });
  return true;
}
